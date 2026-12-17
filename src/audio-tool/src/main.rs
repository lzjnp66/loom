use std::env;
use std::f64::consts::PI;
use std::fs::File;
use std::io::{self, BufWriter, Seek, SeekFrom, Write};
use std::path::Path;
use std::process;

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

const VERSION: &str = "0.1.0";

#[derive(Clone, Copy)]
struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

impl Biquad {
    fn lowpass(sample_rate: f64, cutoff_hz: f64, q: f64) -> Self {
        let w0 = 2.0 * PI * (cutoff_hz / sample_rate).clamp(0.0001, 0.49);
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let alpha = sin_w0 / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self {
            b0: ((1.0 - cos_w0) * 0.5) / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: ((1.0 - cos_w0) * 0.5) / a0,
            a1: (-2.0 * cos_w0) / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    #[inline]
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

struct Lowpass4 {
    s1: [Biquad; 2],
    s2: [Biquad; 2],
    channels: usize,
}

impl Lowpass4 {
    fn new(src_rate: u32, dst_rate: u32, channels: usize) -> Self {
        let cutoff = 0.42 * (src_rate.min(dst_rate) as f64);
        let sr = src_rate as f64;
        // 4th-order Butterworth cascaded Q factors
        let q1 = 0.54119610_f64;
        let q2 = 1.30656296_f64;
        Self {
            s1: [
                Biquad::lowpass(sr, cutoff, q1),
                Biquad::lowpass(sr, cutoff, q1),
            ],
            s2: [
                Biquad::lowpass(sr, cutoff, q2),
                Biquad::lowpass(sr, cutoff, q2),
            ],
            channels,
        }
    }

    #[inline]
    fn process_frame(&mut self, frame: &mut [f32; 2]) {
        for ch in 0..self.channels {
            let y1 = self.s1[ch].process(frame[ch] as f64);
            let y2 = self.s2[ch].process(y1);
            frame[ch] = y2 as f32;
        }
    }
}

struct Resampler {
    src_rate: u32,
    dst_rate: u32,
    dst_channels: usize,
    lowpass: Option<Lowpass4>,
    step: f64,
    next_pos: f64,
    in_index: u64,
    prev: [f32; 2],
    has_prev: bool,
}

impl Resampler {
    fn new(src_rate: u32, dst_rate: u32, dst_channels: usize) -> Self {
        let lowpass = if dst_rate < src_rate {
            Some(Lowpass4::new(src_rate, dst_rate, dst_channels))
        } else {
            None
        };
        Self {
            src_rate,
            dst_rate,
            dst_channels,
            lowpass,
            step: src_rate as f64 / dst_rate as f64,
            next_pos: 0.0,
            in_index: 0,
            prev: [0.0; 2],
            has_prev: false,
        }
    }

    fn push_frame<F>(
        &mut self,
        mut frame: [f32; 2],
        max_frames: Option<u64>,
        emitted_frames: &mut u64,
        emit: &mut F,
    ) -> Result<bool, String>
    where
        F: FnMut(&[f32]) -> Result<(), String>,
    {
        if let Some(cap) = max_frames {
            if *emitted_frames >= cap {
                return Ok(false);
            }
        }

        if let Some(lp) = self.lowpass.as_mut() {
            lp.process_frame(&mut frame);
        }

        if self.src_rate == self.dst_rate {
            emit(&frame[..self.dst_channels])?;
            *emitted_frames += 1;
            self.in_index += 1;
            if let Some(cap) = max_frames {
                return Ok(*emitted_frames < cap);
            }
            return Ok(true);
        }

        if !self.has_prev {
            self.prev = frame;
            self.has_prev = true;
            if self.next_pos <= 0.0 {
                emit(&frame[..self.dst_channels])?;
                *emitted_frames += 1;
                self.next_pos += self.step;
            }
            self.in_index = 1;
            if let Some(cap) = max_frames {
                return Ok(*emitted_frames < cap);
            }
            return Ok(true);
        }

        let cur_idx_f = self.in_index as f64;
        let prev_idx_f = (self.in_index - 1) as f64;
        while self.next_pos <= cur_idx_f {
            if let Some(cap) = max_frames {
                if *emitted_frames >= cap {
                    return Ok(false);
                }
            }
            let frac = (self.next_pos - prev_idx_f).clamp(0.0, 1.0) as f32;
            let mut out = [0.0_f32; 2];
            for ch in 0..self.dst_channels {
                out[ch] = self.prev[ch] + (frame[ch] - self.prev[ch]) * frac;
            }
            emit(&out[..self.dst_channels])?;
            *emitted_frames += 1;
            self.next_pos += self.step;
        }

        self.prev = frame;
        self.in_index += 1;
        if let Some(cap) = max_frames {
            return Ok(*emitted_frames < cap);
        }
        Ok(true)
    }
}

#[inline]
fn mix_frame(slice: &[f32], src_ch: usize, dst_ch: usize) -> [f32; 2] {
    if dst_ch == 1 {
        if src_ch == 1 {
            return [slice[0], 0.0];
        }
        let mut sum = 0.0_f32;
        for s in slice.iter().take(src_ch) {
            sum += *s;
        }
        return [sum / (src_ch as f32), 0.0];
    }

    // dst_ch == 2
    match src_ch {
        0 => [0.0, 0.0],
        1 => [slice[0], slice[0]],
        2 => [slice[0], slice[1]],
        _ => {
            // Mix front left/right + center (if >=3 channels)
            let center = 0.70710677_f32 * slice[2];
            [slice[0] + center, slice[1] + center]
        }
    }
}

#[inline]
fn f32_to_i16(s: f32) -> i16 {
    let clamped = s.clamp(-1.0, 1.0);
    (clamped * 32767.0).round() as i16
}

fn decode_pipeline<W: Write>(
    input_path: &str,
    dst_rate: u32,
    dst_channels: usize,
    limit_sec: Option<u64>,
    writer: &mut W,
) -> Result<u64, String> {
    let file = File::open(input_path)
        .map_err(|e| format!("cannot open input '{}': {}", input_path, e))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = Path::new(input_path).extension().and_then(|s| s.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("probe failed: {}", e))?;

    let mut format = probed.format;
    let track = format
        .default_track()
        .filter(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .or_else(|| {
            format
                .tracks()
                .iter()
                .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        })
        .ok_or_else(|| "no supported audio track found".to_string())?;

    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("unsupported audio codec: {}", e))?;

    let max_frames = limit_sec.and_then(|sec| {
        if sec == 0 {
            None
        } else {
            Some(sec.saturating_mul(dst_rate as u64))
        }
    });

    let mut sample_buf: Option<SampleBuffer<f32>> = None;
    let mut last_spec = None;
    let mut resampler: Option<Resampler> = None;
    let mut emitted_frames: u64 = 0;

    let mut emit = |samples: &[f32]| -> Result<(), String> {
        for &s in samples {
            let bytes = f32_to_i16(s).to_le_bytes();
            writer
                .write_all(&bytes)
                .map_err(|e| format!("write failed: {}", e))?;
        }
        Ok(())
    };

    'packets: loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(ref e)) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(Error::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(err) => return Err(format!("read packet failed: {}", err)),
        };

        if packet.track_id() != track_id {
            continue;
        }

        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(Error::DecodeError(_)) => continue,
            Err(Error::IoError(ref e)) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(Error::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(err) => return Err(format!("decode failed: {}", err)),
        };

        let spec = *decoded.spec();
        let src_rate = spec.rate;
        let src_ch = spec.channels.count();
        if src_rate == 0 || src_ch == 0 {
            continue;
        }

        let need_new_buf = match (&sample_buf, &last_spec) {
            (Some(buf), Some(prev_spec)) => {
                buf.capacity() < decoded.capacity() || *prev_spec != spec
            }
            _ => true,
        };
        if need_new_buf {
            sample_buf = Some(SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
            last_spec = Some(spec);
        }

        let sbuf = sample_buf.as_mut().unwrap();
        sbuf.copy_interleaved_ref(decoded);
        let interleaved = sbuf.samples();
        let frame_count = interleaved.len() / src_ch;
        if frame_count == 0 {
            continue;
        }

        let need_new_resampler = match resampler.as_ref() {
            Some(r) => r.src_rate != src_rate,
            None => true,
        };
        if need_new_resampler {
            resampler = Some(Resampler::new(src_rate, dst_rate, dst_channels));
        }
        let rs = resampler.as_mut().unwrap();

        for i in 0..frame_count {
            let start = i * src_ch;
            let frame = mix_frame(&interleaved[start..start + src_ch], src_ch, dst_channels);
            let cont = rs.push_frame(frame, max_frames, &mut emitted_frames, &mut emit)?;
            if !cont {
                break 'packets;
            }
        }
    }

    writer
        .flush()
        .map_err(|e| format!("flush failed: {}", e))?;

    Ok(emitted_frames)
}

fn write_wav_header<W: Write>(
    writer: &mut W,
    sample_rate: u32,
    channels: u16,
    data_bytes: u32,
) -> io::Result<()> {
    let block_align = channels * 2;
    let byte_rate = sample_rate * (block_align as u32);
    let chunk_size = 36_u32.saturating_add(data_bytes);

    writer.write_all(b"RIFF")?;
    writer.write_all(&chunk_size.to_le_bytes())?;
    writer.write_all(b"WAVE")?;
    writer.write_all(b"fmt ")?;
    writer.write_all(&16_u32.to_le_bytes())?;
    writer.write_all(&1_u16.to_le_bytes())?;
    writer.write_all(&channels.to_le_bytes())?;
    writer.write_all(&sample_rate.to_le_bytes())?;
    writer.write_all(&byte_rate.to_le_bytes())?;
    writer.write_all(&block_align.to_le_bytes())?;
    writer.write_all(&16_u16.to_le_bytes())?;
    writer.write_all(b"data")?;
    writer.write_all(&data_bytes.to_le_bytes())?;
    Ok(())
}

fn run_pcm(args: &[String]) -> Result<(), String> {
    let mut input: Option<String> = None;
    let mut rate: u32 = 8000;
    let mut channels: usize = 1;
    let mut limit_sec: Option<u64> = Some(480);

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--input" => {
                i += 1;
                input = Some(args.get(i).ok_or("missing value for --input")?.clone());
            }
            "--rate" => {
                i += 1;
                rate = args
                    .get(i)
                    .ok_or("missing value for --rate")?
                    .parse::<u32>()
                    .map_err(|_| "invalid --rate")?;
            }
            "--channels" => {
                i += 1;
                channels = args
                    .get(i)
                    .ok_or("missing value for --channels")?
                    .parse::<usize>()
                    .map_err(|_| "invalid --channels")?;
            }
            "--limit-sec" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or("missing value for --limit-sec")?
                    .parse::<u64>()
                    .map_err(|_| "invalid --limit-sec")?;
                limit_sec = if v == 0 { None } else { Some(v) };
            }
            other => return Err(format!("unknown option for pcm: {}", other)),
        }
        i += 1;
    }

    let input_path = input.ok_or("pcm requires --input <path>")?;
    if rate == 0 || rate > 192000 {
        return Err("rate out of range (1..192000)".to_string());
    }
    if channels != 1 && channels != 2 {
        return Err("channels must be 1 or 2".to_string());
    }

    let stdout = io::stdout();
    let mut writer = BufWriter::with_capacity(64 * 1024, stdout.lock());
    decode_pipeline(&input_path, rate, channels, limit_sec, &mut writer)?;
    Ok(())
}

fn run_wav(args: &[String]) -> Result<(), String> {
    let mut input: Option<String> = None;
    let mut output: Option<String> = None;
    let mut rate: u32 = 44100;
    let mut channels: usize = 2;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--input" => {
                i += 1;
                input = Some(args.get(i).ok_or("missing value for --input")?.clone());
            }
            "--output" => {
                i += 1;
                output = Some(args.get(i).ok_or("missing value for --output")?.clone());
            }
            "--rate" => {
                i += 1;
                rate = args
                    .get(i)
                    .ok_or("missing value for --rate")?
                    .parse::<u32>()
                    .map_err(|_| "invalid --rate")?;
            }
            "--channels" => {
                i += 1;
                channels = args
                    .get(i)
                    .ok_or("missing value for --channels")?
                    .parse::<usize>()
                    .map_err(|_| "invalid --channels")?;
            }
            other => return Err(format!("unknown option for wav: {}", other)),
        }
        i += 1;
    }

    let input_path = input.ok_or("wav requires --input <path>")?;
    let output_path = output.ok_or("wav requires --output <path>")?;
    if rate == 0 || rate > 192000 {
        return Err("rate out of range (1..192000)".to_string());
    }
    if channels != 1 && channels != 2 {
        return Err("channels must be 1 or 2".to_string());
    }

    let out_file = File::create(&output_path)
        .map_err(|e| format!("cannot create output '{}': {}", output_path, e))?;
    let mut writer = BufWriter::with_capacity(64 * 1024, out_file);
    write_wav_header(&mut writer, rate, channels as u16, 0)
        .map_err(|e| format!("write wav header failed: {}", e))?;

    let frames = decode_pipeline(&input_path, rate, channels, None, &mut writer)?;
    let data_bytes_u64 = frames.saturating_mul((channels as u64) * 2);
    let data_bytes = data_bytes_u64.min(u32::MAX as u64) as u32;

    let mut file = writer
        .into_inner()
        .map_err(|e| format!("flush wav failed: {}", e))?;
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("seek wav header failed: {}", e))?;
    write_wav_header(&mut file, rate, channels as u16, data_bytes)
        .map_err(|e| format!("patch wav header failed: {}", e))?;
    file.flush()
        .map_err(|e| format!("flush wav header failed: {}", e))?;
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--help" || args[0] == "-h" {
        eprintln!("usage: loom-audio <--version | pcm ... | wav ...>");
        if args.is_empty() {
            process::exit(2);
        }
        return;
    }

    if args[0] == "--version" || args[0] == "-V" {
        println!("loom-audio {}", VERSION);
        return;
    }

    let res = match args[0].as_str() {
        "pcm" => run_pcm(&args[1..]),
        "wav" => run_wav(&args[1..]),
        other => Err(format!("unknown subcommand: {}", other)),
    };

    if let Err(err) = res {
        eprintln!("loom-audio: {}", err);
        process::exit(1);
    }
}
