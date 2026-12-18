using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace PenguinWall
{
    /// <summary>
    /// §3.5 V3 独立置顶小窗与桌面投放共用的轻量化 HTML 播放页生成与临时文件管理。
    /// 复用 ui/vendor/hls.min.js（若存在）实现无框架 HLS/直链播放、外挂字幕、双通道弹幕与双向状态桥。
    /// </summary>
    internal static class VideoSurfacePage
    {
        public static string BuildHtml(string mode)
        {
            bool isMini = string.Equals(mode, "mini", StringComparison.OrdinalIgnoreCase);
            string hlsScriptTag = BuildInlineHlsScriptTag();
            StringBuilder sb = new StringBuilder();
            sb.Append("<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n");
            sb.Append("<title>").Append(isMini ? "Loom 影视小窗" : "Loom 影视桌面投放").Append("</title>\n");
            sb.Append("<style>\n");
            sb.Append("*{box-sizing:border-box;}\n");
            sb.Append("html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#05070b;color:#eef4fb;font-family:'Microsoft YaHei UI','Segoe UI',sans-serif;user-select:none;}\n");
            sb.Append(".stage{position:relative;width:100%;height:100%;display:flex;align-items:center;justify-content:center;background:#05070b;overflow:hidden;}\n");
            sb.Append("#v{width:100%;height:100%;background:#000;object-fit:contain;display:block;}\n");
            sb.Append(".stage.aspect-cover #v{object-fit:cover;}\n");
            sb.Append(".stage.aspect-16x9 #v{object-fit:fill;}\n");
            sb.Append(".stage.aspect-4x3 #v{width:75%;height:100%;object-fit:fill;}\n");
            sb.Append("#dm{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:2;}\n");
            sb.Append("#sub{position:absolute;left:5%;right:5%;bottom:10%;display:none;justify-content:center;text-align:center;pointer-events:none;z-index:3;}\n");
            sb.Append(".sub-line{display:inline-block;padding:4px 12px;border-radius:8px;background:rgba(5,7,11,0.68);color:#fff;font-weight:600;line-height:1.35;text-shadow:0 1px 4px rgba(0,0,0,0.95);}\n");
            if (isMini)
            {
                sb.Append(".hud{position:absolute;left:0;right:0;z-index:5;opacity:0;transition:opacity 0.18s ease;pointer-events:none;}\n");
                sb.Append(".stage:hover .hud,.stage.paused .hud,.stage.hud-lock .hud{opacity:1;pointer-events:auto;}\n");
                sb.Append(".hud-top{top:0;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:linear-gradient(180deg,rgba(6,9,14,0.86) 0%,rgba(6,9,14,0) 100%);}\n");
                sb.Append(".drag-zone{flex:1;min-width:0;display:flex;align-items:center;gap:6px;cursor:move;padding:2px 4px;}\n");
                sb.Append(".title{font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}\n");
                sb.Append(".ep{font-size:11px;color:#9db2c9;white-space:nowrap;flex-shrink:0;}\n");
                sb.Append(".hud-actions{display:flex;align-items:center;gap:5px;flex-shrink:0;}\n");
                sb.Append(".hud-bot{bottom:0;padding:12px 10px 8px;background:linear-gradient(0deg,rgba(6,9,14,0.90) 0%,rgba(6,9,14,0) 100%);display:flex;flex-direction:column;gap:6px;}\n");
                sb.Append(".seek-row{display:flex;align-items:center;gap:8px;}\n");
                sb.Append(".seek-row input[type=range]{flex:1;accent-color:#5ce1e6;cursor:pointer;}\n");
                sb.Append(".time{font-size:11px;color:#c9d6e4;font-variant-numeric:tabular-nums;min-width:86px;text-align:right;}\n");
                sb.Append(".ctrl-row{display:flex;align-items:center;justify-content:space-between;gap:6px;}\n");
                sb.Append(".grp{display:flex;align-items:center;gap:5px;}\n");
                sb.Append(".btn{height:24px;padding:0 8px;border-radius:6px;border:1px solid rgba(255,255,255,0.2);background:rgba(16,22,34,0.78);color:#eef4fb;font:inherit;font-size:11px;cursor:pointer;}\n");
                sb.Append(".btn:hover{border-color:#5ce1e6;color:#fff;background:rgba(28,40,58,0.9);}\n");
                sb.Append(".btn.primary{background:rgba(92,225,230,0.22);border-color:rgba(92,225,230,0.65);color:#aef6f8;}\n");
                sb.Append(".btn[hidden]{display:none;}\n");
                sb.Append(".vol{width:64px;accent-color:#5ce1e6;cursor:pointer;}\n");
                sb.Append(".stage:hover #sub,.stage.paused #sub{bottom:16%;}\n");
            }
            sb.Append("@media (prefers-reduced-motion:reduce){.hud{transition:none;}}\n");
            sb.Append(".motion-off .hud{transition:none;}\n");
            sb.Append("</style>\n");
            sb.Append(hlsScriptTag);
            sb.Append("</head>\n<body>\n");
            sb.Append("<div class=\"stage\" id=\"stage\">\n");
            sb.Append("  <video id=\"v\" playsinline></video>\n");
            sb.Append("  <canvas id=\"dm\"></canvas>\n");
            sb.Append("  <div id=\"sub\"></div>\n");
            if (isMini)
            {
                sb.Append("  <div class=\"hud hud-top\" id=\"vidMiniTop\">\n");
                sb.Append("    <div class=\"drag-zone\" id=\"dragZone\" title=\"按住拖动小窗\"><span class=\"title\" id=\"lblTitle\">Loom 影视小窗</span><span class=\"ep\" id=\"lblEp\"></span></div>\n");
                sb.Append("    <div class=\"hud-actions\">\n");
                sb.Append("      <button class=\"btn\" id=\"btnSwitchCast\" data-act=\"switchCast\" title=\"一键投放到桌面壁纸层\">投到桌面</button>\n");
                sb.Append("      <button class=\"btn primary\" data-act=\"returnPanel\" title=\"回到控制面板继续播放\">回面板</button>\n");
                sb.Append("      <button class=\"btn\" data-act=\"close\" title=\"关闭置顶小窗\">×</button>\n");
                sb.Append("    </div>\n");
                sb.Append("  </div>\n");
                sb.Append("  <div class=\"hud hud-bot\" id=\"vidMiniBot\">\n");
                sb.Append("    <div class=\"seek-row\"><input type=\"range\" id=\"seek\" min=\"0\" max=\"100\" step=\"1\" value=\"0\"><span class=\"time\" id=\"lblTime\">00:00 / 00:00</span></div>\n");
                sb.Append("    <div class=\"ctrl-row\">\n");
                sb.Append("      <div class=\"grp\">\n");
                sb.Append("        <button class=\"btn primary\" id=\"btnPlay\" data-act=\"toggle\">播放</button>\n");
                sb.Append("        <button class=\"btn\" data-act=\"prev\">上一集</button>\n");
                sb.Append("        <button class=\"btn\" data-act=\"next\">下一集</button>\n");
                sb.Append("      </div>\n");
                sb.Append("      <div class=\"grp\">\n");
                sb.Append("        <button class=\"btn\" id=\"btnDm\" data-act=\"toggleDanmaku\">弹幕开</button>\n");
                sb.Append("        <button class=\"btn\" id=\"btnMute\" data-act=\"mute\">静音</button>\n");
                sb.Append("        <input type=\"range\" class=\"vol\" id=\"vol\" min=\"0\" max=\"100\" step=\"2\" value=\"80\">\n");
                sb.Append("      </div>\n");
                sb.Append("    </div>\n");
                sb.Append("  </div>\n");
            }
            sb.Append("</div>\n");
            sb.Append("<script>\n");
            sb.Append("(function(){\n");
            sb.Append("  'use strict';\n");
            sb.Append("  var IS_MINI=").Append(isMini ? "true" : "false").Append(";\n");
            sb.Append("  var host=(window.chrome&&window.chrome.webview)?window.chrome.webview:null;\n");
            sb.Append("  var stage=document.getElementById('stage'), vid=document.getElementById('v'), dmCanvas=document.getElementById('dm'), subEl=document.getElementById('sub');\n");
            sb.Append("  var dmCtx=dmCanvas?dmCanvas.getContext('2d'):null;\n");
            sb.Append("  var hls=null, curSpec=null, pendingSeek=0, lastEmitAt=0, suspended=false, wasPlayingOnSuspend=false, watchT=0, lastPos=0, lastAdvAt=Date.now(), lastRecAt=0, recCnt=0;\n");
            sb.Append("  var subOn=true, subFontSize=20, subOffset=0, subCues=[];\n");
            sb.Append("  var dmOn=true, dmOpacity=0.85, dmFontSize=18, dmArea=0.5, dmItems=[];\n");
            sb.Append("  var dmRaf=0, dmActive=[], dmCursor=0, dmLastTick=0, dmTrackAt=[], dmLastSec=0, dmPlaying=false, motionOff=false;\n");
            sb.Append("  function post(o){ try{ if(host) host.postMessage(JSON.stringify(o)); }catch(e){} }\n");
            sb.Append("  function fmt(sec){ var t=Math.max(0,Math.floor(Number(sec)||0)), h=Math.floor(t/3600), m=Math.floor((t%3600)/60), s=t%60, p=function(n){return n<10?'0'+n:String(n);}; return h>0?(h+':'+p(m)+':'+p(s)):(p(m)+':'+p(s)); }\n");
            sb.Append("  function esc(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }\n");
            sb.Append("  function reduceMotion(){ if(motionOff) return true; try{ return !!(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches); }catch(e){ return false; } }\n");
            sb.Append("  function applyAspect(a){ stage.classList.remove('aspect-cover','aspect-16x9','aspect-4x3'); if(a==='cover') stage.classList.add('aspect-cover'); else if(a==='16:9') stage.classList.add('aspect-16x9'); else if(a==='4:3') stage.classList.add('aspect-4x3'); }\n");
            sb.Append("  function renderSub(sec){\n");
            sb.Append("    if(!subEl) return;\n");
            sb.Append("    if(!subOn||!subCues||!subCues.length){ subEl.style.display='none'; subEl.innerHTML=''; return; }\n");
            sb.Append("    var t=(Number(sec)||0)-(Number(subOffset)||0), out=[];\n");
            sb.Append("    for(var i=0;i<subCues.length;i++){ var c=subCues[i]; if(t>=c.start&&t<=c.end) out.push(c.text); else if(c.start>t) break; }\n");
            sb.Append("    if(!out.length){ subEl.style.display='none'; subEl.innerHTML=''; return; }\n");
            sb.Append("    subEl.style.display='flex';\n");
            sb.Append("    subEl.style.fontSize=Math.max(12,Math.min(40,Number(subFontSize)||20))+'px';\n");
            sb.Append("    subEl.innerHTML='<span class=\"sub-line\">'+esc(out.join('\\n')).replace(/\\n/g,'<br>')+'</span>';\n");
            sb.Append("  }\n");
            sb.Append("  function stopDm(){ if(dmRaf){ cancelAnimationFrame(dmRaf); dmRaf=0; } }\n");
            sb.Append("  function clearDm(){ if(dmCanvas&&dmCtx) dmCtx.clearRect(0,0,dmCanvas.width,dmCanvas.height); }\n");
            sb.Append("  function syncDmSize(){ if(!dmCanvas||!dmCtx) return false; var r=dmCanvas.getBoundingClientRect(); var w=Math.max(320,Math.round(r.width||640)), h=Math.max(180,Math.round(r.height||360)); if(dmCanvas.width!==w||dmCanvas.height!==h){ dmCanvas.width=w; dmCanvas.height=h; } return true; }\n");
            sb.Append("  function dmSeek(sec){ var t=Math.max(0,Number(sec)||0); dmLastSec=t; dmActive=[]; dmTrackAt=[]; dmCursor=0; for(var i=0;i<dmItems.length;i++){ if(dmItems[i].time>=t-0.2){ dmCursor=i; break; } dmCursor=i+1; } clearDm(); }\n");
            sb.Append("  function spawnDm(item,now,w,lanes,lh){\n");
            sb.Append("    var tw=dmCtx.measureText(item.text||'').width, lane=0;\n");
            sb.Append("    if((item.mode||'scroll')==='scroll'){\n");
            sb.Append("      var best=-1; for(var i=0;i<lanes;i++){ if((dmTrackAt[i]||0)<=now){ best=i; break; } }\n");
            sb.Append("      lane=best>=0?best:Math.floor(Math.random()*lanes);\n");
            sb.Append("      var dur=6800, spd=(w+tw)/(dur/1000); dmTrackAt[lane]=now+((tw+32)/spd)*1000;\n");
            sb.Append("      dmActive.push({text:item.text||'',color:item.color||'#fff',mode:'scroll',x:w+8,y:(lane+1)*lh,speed:spd,width:tw,born:now,dur:dur});\n");
            sb.Append("    }else{\n");
            sb.Append("      lane=Math.floor(Math.random()*lanes);\n");
            sb.Append("      var y=item.mode==='bottom'?Math.max(lh,dmCanvas.height-(lane+1)*lh):(lane+1)*lh;\n");
            sb.Append("      dmActive.push({text:item.text||'',color:item.color||'#fff',mode:item.mode,x:Math.max(8,(w-tw)/2),y:y,speed:0,width:tw,born:now,dur:4000});\n");
            sb.Append("    }\n");
            sb.Append("  }\n");
            sb.Append("  function tickDm(now){\n");
            sb.Append("    dmRaf=0;\n");
            sb.Append("    if(!dmPlaying||!dmOn||reduceMotion()||suspended){ clearDm(); return; }\n");
            sb.Append("    if(!syncDmSize()) return;\n");
            sb.Append("    var cur=Number(vid.currentTime)||0; if(Math.abs(cur-dmLastSec)>1.8) dmSeek(cur); dmLastSec=cur;\n");
            sb.Append("    var dt=dmLastTick?Math.min(0.1,(now-dmLastTick)/1000):0.016; dmLastTick=now;\n");
            sb.Append("    var fs=Math.max(12,Math.min(32,Number(dmFontSize)||18)), lh=Math.round(fs*1.4);\n");
            sb.Append("    var uh=Math.max(lh,Math.floor(dmCanvas.height*Math.max(0.25,Math.min(1,Number(dmArea)||0.5))));\n");
            sb.Append("    var lanes=Math.max(1,Math.floor(uh/lh));\n");
            sb.Append("    dmCtx.font='600 '+fs+'px \"Microsoft YaHei UI\",sans-serif';\n");
            sb.Append("    while(dmCursor<dmItems.length&&dmItems[dmCursor].time<=cur+0.05){ if(dmItems[dmCursor].time>=cur-1.0&&dmActive.length<120) spawnDm(dmItems[dmCursor],now,dmCanvas.width,lanes,lh); dmCursor++; }\n");
            sb.Append("    dmCtx.clearRect(0,0,dmCanvas.width,dmCanvas.height);\n");
            sb.Append("    dmCtx.globalAlpha=Math.max(0.15,Math.min(1,Number(dmOpacity)||0.85));\n");
            sb.Append("    dmCtx.lineWidth=2.5; dmCtx.strokeStyle='rgba(0,0,0,0.72)';\n");
            sb.Append("    var next=[];\n");
            sb.Append("    for(var i=0;i<dmActive.length;i++){ var d=dmActive[i];\n");
            sb.Append("      if(d.mode==='scroll'){ d.x-=d.speed*dt; if(d.x+d.width<-16) continue; } else if(now-d.born>d.dur) continue;\n");
            sb.Append("      dmCtx.strokeText(d.text,d.x,d.y); dmCtx.fillStyle=d.color; dmCtx.fillText(d.text,d.x,d.y); next.push(d);\n");
            sb.Append("    }\n");
            sb.Append("    dmActive=next; dmCtx.globalAlpha=1;\n");
            sb.Append("    if(dmPlaying&&dmOn&&!reduceMotion()&&!suspended) dmRaf=requestAnimationFrame(tickDm);\n");
            sb.Append("  }\n");
            sb.Append("  function syncDmPlay(play){ dmPlaying=!!play; if(!dmPlaying||!dmOn||reduceMotion()||suspended){ stopDm(); if(!dmOn) clearDm(); return; } if(!dmRaf){ dmLastTick=0; dmRaf=requestAnimationFrame(tickDm); } }\n");
            sb.Append("  function syncHud(){\n");
            sb.Append("    stage.classList.toggle('paused',!!vid.paused);\n");
            sb.Append("    if(!IS_MINI) return;\n");
            sb.Append("    var bp=document.getElementById('btnPlay'), bm=document.getElementById('btnMute'), bd=document.getElementById('btnDm');\n");
            sb.Append("    var sk=document.getElementById('seek'), tm=document.getElementById('lblTime'), vl=document.getElementById('vol');\n");
            sb.Append("    if(bp) bp.textContent=vid.paused?'播放':'暂停';\n");
            sb.Append("    if(bm) bm.textContent=vid.muted?'取消静音':'静音';\n");
            sb.Append("    if(bd) bd.textContent=dmOn?'弹幕开':'弹幕关';\n");
            sb.Append("    var c=Number(vid.currentTime)||0, d=isFinite(vid.duration)?Number(vid.duration):0;\n");
            sb.Append("    if(sk&&d>0){ sk.max=String(Math.floor(d)); sk.value=String(Math.min(Math.floor(d),Math.floor(c))); }\n");
            sb.Append("    if(tm) tm.textContent=fmt(c)+' / '+fmt(d);\n");
            sb.Append("    if(vl) vl.value=String(Math.round((Number(vid.volume)||0)*100));\n");
            sb.Append("  }\n");
            sb.Append("  function emitState(force){\n");
            sb.Append("    var now=Date.now(); if(!force&&now-lastEmitAt<450) return; lastEmitAt=now;\n");
            sb.Append("    post({type:'state',playing:!vid.paused,paused:!!vid.paused,currentTime:Number(vid.currentTime)||0,duration:isFinite(vid.duration)?Number(vid.duration):0,volume:Math.round((Number(vid.volume)||0)*100),muted:!!vid.muted,dmOn:!!dmOn,subOn:!!subOn});\n");
            sb.Append("  }\n");
            sb.Append("  function tryPlay(){ if(suspended) return; try{ var p=vid.play(); if(p&&p.catch) p.catch(function(){}); }catch(e){} }\n");
            sb.Append("  function resetMedia(){ if(watchT){ clearInterval(watchT); watchT=0; } stopDm(); clearDm(); if(hls){ try{ hls.destroy(); }catch(e){} hls=null; } try{ vid.pause(); vid.removeAttribute('src'); if(vid.load) vid.load(); }catch(e){} lastPos=0; recCnt=0; if(IS_MINI){ var sk=document.getElementById('seek'), tm=document.getElementById('lblTime'); if(sk){ sk.max='100'; sk.value='0'; } if(tm) tm.textContent='00:00 / 00:00'; } }\n");
            sb.Append("  function applyOverlays(o,skipEmit){\n");
            sb.Append("    if(!o) return;\n");
            sb.Append("    if(typeof o.subOn==='boolean') subOn=o.subOn;\n");
            sb.Append("    if(o.subFontSize!=null) subFontSize=Number(o.subFontSize)||20;\n");
            sb.Append("    if(o.subOffsetSec!=null) subOffset=Number(o.subOffsetSec)||0;\n");
            sb.Append("    if(Array.isArray(o.subCues)) subCues=o.subCues;\n");
            sb.Append("    if(typeof o.dmOn==='boolean') dmOn=o.dmOn;\n");
            sb.Append("    if(o.dmOpacity!=null) dmOpacity=Number(o.dmOpacity)||0.85;\n");
            sb.Append("    if(o.dmFontSize!=null) dmFontSize=Number(o.dmFontSize)||18;\n");
            sb.Append("    if(o.dmArea!=null) dmArea=Number(o.dmArea)||0.5;\n");
            sb.Append("    if(Array.isArray(o.dmItems)){ dmItems=o.dmItems; dmSeek(vid.currentTime||0); }\n");
            sb.Append("    renderSub(vid.currentTime||0); syncDmPlay(!vid.paused); syncHud(); if(!skipEmit) emitState(true);\n");
            sb.Append("  }\n");
            sb.Append("  function jumpHole(){ if(!vid||!vid.buffered||!vid.buffered.length) return false; var c=Number(vid.currentTime)||0; for(var i=0;i<vid.buffered.length;i++){ var st=vid.buffered.start(i); if(st>c+0.05&&st-c<=6){ try{ vid.currentTime=st+0.05; tryPlay(); return true; }catch(e){} } } return false; }\n");
            sb.Append("  function startWatch(){ if(watchT) clearInterval(watchT); lastPos=Number(vid.currentTime)||0; lastAdvAt=Date.now(); recCnt=0; watchT=setInterval(function(){ if(!curSpec||!curSpec.proxyUrl||vid.paused||vid.ended||suspended){ lastAdvAt=Date.now(); return; } var c=Number(vid.currentTime)||0; if(Math.abs(c-lastPos)>=0.05){ lastPos=c; lastAdvAt=Date.now(); if(recCnt>0&&Date.now()-lastRecAt>=1500) recCnt=0; return; } var now=Date.now(); if(now-lastAdvAt<4500||now-lastRecAt<4000||recCnt>=5) return; lastRecAt=now; if(jumpHole()){ lastPos=Number(vid.currentTime)||0; return; } recCnt++; var d=isFinite(vid.duration)?vid.duration:0, nt=(d>1&&c+0.35<d)?(c+0.3):c; if(hls){ if(recCnt%2===1){ if(nt>c){ try{ vid.currentTime=nt; }catch(e){} } if(hls.startLoad){ try{ hls.startLoad(nt); }catch(e){} } }else{ if(recCnt>=4&&hls.swapAudioCodec){ try{ hls.swapAudioCodec(); }catch(e){} } if(hls.recoverMediaError){ try{ hls.recoverMediaError(); }catch(e){} } } }else if(d>1&&c+0.25<d){ try{ vid.currentTime=c+0.15; }catch(e){} } lastPos=Number(vid.currentTime)||0; tryPlay(); },1500); }\n");
            sb.Append("  function loadSpec(spec){\n");
            sb.Append("    resetMedia();\n");
            sb.Append("    curSpec=spec||{}; pendingSeek=Number(curSpec.currentTime)||0;\n");
            sb.Append("    if(IS_MINI){\n");
            sb.Append("      var lt=document.getElementById('lblTitle'), le=document.getElementById('lblEp'), bc=document.getElementById('btnSwitchCast');\n");
            sb.Append("      if(lt) lt.textContent=curSpec.title||'Loom 影视小窗';\n");
            sb.Append("      if(le) le.textContent=curSpec.episodeName||'';\n");
            sb.Append("      if(bc) bc.hidden=(curSpec.castAllowed===false);\n");
            sb.Append("    }\n");
            sb.Append("    motionOff=(curSpec.motion===false); document.documentElement.classList.toggle('motion-off',motionOff);\n");
            sb.Append("    applyAspect(curSpec.aspect||'contain');\n");
            sb.Append("    vid.volume=Math.max(0,Math.min(1,(Number(curSpec.volume!=null?curSpec.volume:80))/100));\n");
            sb.Append("    vid.muted=!!curSpec.muted;\n");
            sb.Append("    vid.playbackRate=Math.max(0.25,Math.min(4,Number(curSpec.rate)||1));\n");
            sb.Append("    applyOverlays(curSpec,true);\n");
            sb.Append("    var url=curSpec.proxyUrl||''; if(!url) return;\n");
            sb.Append("    if(curSpec.isHls&&typeof window.Hls==='function'&&window.Hls.isSupported()){\n");
            sb.Append("      var mRet=0, lastM=0, nRet=0, lastN=0;\n");
            sb.Append("      hls=new window.Hls({enableWorker:false,lowLatencyMode:false,backBufferLength:60,maxBufferLength:30,maxMaxBufferLength:60,maxBufferHole:1.5,nudgeOffset:0.25,nudgeMaxRetry:8,fragLoadingTimeOut:20000,fragLoadingMaxRetry:6});\n");
            sb.Append("      hls.on(window.Hls.Events.MANIFEST_PARSED,function(){ if(pendingSeek>0){ try{ vid.currentTime=pendingSeek; }catch(e){} pendingSeek=0; } if(!curSpec.paused&&!suspended) tryPlay(); syncHud(); });\n");
            sb.Append("      hls.on(window.Hls.Events.ERROR,function(_ev,data){ if(!data) return; if(!data.fatal){ if(data.details==='bufferStalledError') jumpHole(); return; } var now=Date.now(), et=(window.Hls.ErrorTypes||{}); if(data.type===et.MEDIA_ERROR&&mRet<4&&now-lastM>=4000){ mRet++; lastM=now; if(mRet>=2&&hls.swapAudioCodec){ try{ hls.swapAudioCodec(); }catch(e){} } if(hls.recoverMediaError) hls.recoverMediaError(); return; } var hc=data.response&&data.response.code; if(data.type===et.NETWORK_ERROR&&data.details!=='manifestParsingError'&&data.details!=='manifestIncompatibleCodecsError'&&hc!==403&&hc!==404&&nRet<4&&now-lastN>=2000){ nRet++; lastN=now; if(hls.startLoad) hls.startLoad(); return; } post({type:'error',message:'HLS 播放失败: '+(data.details||data.type||'unknown')}); });\n");
            sb.Append("      hls.loadSource(url); hls.attachMedia(vid);\n");
            sb.Append("    }else{\n");
            sb.Append("      vid.src=url; if(!curSpec.paused&&!suspended) tryPlay();\n");
            sb.Append("    }\n");
            sb.Append("    startWatch(); syncHud();\n");
            sb.Append("    post({type:'state',playing:!curSpec.paused,paused:!!curSpec.paused,currentTime:pendingSeek,duration:0,volume:Math.round((Number(vid.volume)||0)*100),muted:!!vid.muted,dmOn:!!dmOn,subOn:!!subOn});\n");
            sb.Append("  }\n");
            sb.Append("  vid.onloadedmetadata=function(){ if(pendingSeek>0&&isFinite(vid.duration)){ try{ vid.currentTime=Math.min(pendingSeek,Math.max(0,vid.duration-1)); }catch(e){} pendingSeek=0; } syncHud(); emitState(true); };\n");
            sb.Append("  vid.ontimeupdate=function(){ var c=Number(vid.currentTime)||0; if(Math.abs(c-lastPos)>=0.05){ lastPos=c; lastAdvAt=Date.now(); if(recCnt>0&&Date.now()-lastRecAt>=1500) recCnt=0; } renderSub(vid.currentTime); syncHud(); emitState(false); };\n");
            sb.Append("  vid.onplay=function(){ syncDmPlay(true); syncHud(); emitState(true); };\n");
            sb.Append("  vid.onpause=function(){ syncDmPlay(false); syncHud(); emitState(true); };\n");
            sb.Append("  vid.onvolumechange=function(){ syncHud(); emitState(true); };\n");
            sb.Append("  vid.onended=function(){ syncDmPlay(false); syncHud(); emitState(true); post({type:'ended'}); };\n");
            sb.Append("  vid.onerror=function(){ post({type:'error',message:'视频解码或网络加载失败'}); };\n");
            sb.Append("  if(IS_MINI){\n");
            sb.Append("    var dz=document.getElementById('dragZone'); if(dz) dz.addEventListener('pointerdown',function(ev){ if(ev.button===0) post({type:'action',action:'drag'}); });\n");
            sb.Append("    document.addEventListener('click',function(ev){\n");
            sb.Append("      var b=ev.target.closest('[data-act]'); if(!b) return;\n");
            sb.Append("      var a=b.dataset.act;\n");
            sb.Append("      if(a==='toggle'){ if(vid.paused) tryPlay(); else vid.pause(); return; }\n");
            sb.Append("      if(a==='mute'){ vid.muted=!vid.muted; syncHud(); emitState(true); return; }\n");
            sb.Append("      if(a==='toggleDanmaku'){ dmOn=!dmOn; syncDmPlay(!vid.paused); syncHud(); emitState(true); post({type:'action',action:'toggleDanmaku',dmOn:dmOn}); return; }\n");
            sb.Append("      post({type:'action',action:a});\n");
            sb.Append("    });\n");
            sb.Append("    var sk=document.getElementById('seek'); if(sk) sk.addEventListener('input',function(){ var t=Number(sk.value)||0; if(isFinite(vid.duration)) vid.currentTime=t; dmSeek(t); renderSub(t); syncHud(); emitState(true); });\n");
            sb.Append("    var vl=document.getElementById('vol'); if(vl) vl.addEventListener('input',function(){ var v=Math.max(0,Math.min(100,Number(vl.value)||0)); vid.volume=v/100; vid.muted=(v===0); syncHud(); emitState(true); });\n");
            sb.Append("  }\n");
            sb.Append("  if(host){ host.addEventListener('message',function(ev){\n");
            sb.Append("    var m=ev.data; if(!m||!m.type) return;\n");
            sb.Append("    if(m.type==='init'){ loadSpec(m.spec); return; }\n");
            sb.Append("    if(m.type!=='cmd') return;\n");
            sb.Append("    var act=m.action;\n");
            sb.Append("    if(act==='play'){ suspended=false; tryPlay(); }\n");
            sb.Append("    else if(act==='pause'){ vid.pause(); }\n");
            sb.Append("    else if(act==='toggle'){ if(vid.paused){ suspended=false; tryPlay(); } else vid.pause(); }\n");
            sb.Append("    else if(act==='seek'){ var st=Math.max(0,Number(m.time)||0); if(isFinite(vid.duration)){ vid.currentTime=Math.min(vid.duration,st); pendingSeek=0; }else{ pendingSeek=st; } dmSeek(st); renderSub(st); syncHud(); emitState(true); }\n");
            sb.Append("    else if(act==='setVolume'){ var v=Math.max(0,Math.min(100,Number(m.value)||0)); vid.volume=v/100; vid.muted=(v===0); syncHud(); emitState(true); }\n");
            sb.Append("    else if(act==='setMuted'){ vid.muted=!!m.value; syncHud(); emitState(true); }\n");
            sb.Append("    else if(act==='setRate'){ vid.playbackRate=Math.max(0.25,Math.min(4,Number(m.value)||1)); }\n");
            sb.Append("    else if(act==='setAspect'){ applyAspect(m.value||'contain'); }\n");
            sb.Append("    else if(act==='setDanmaku'){ dmOn=(m.value!==undefined)?!!m.value:!dmOn; syncDmPlay(!vid.paused); syncHud(); emitState(true); }\n");
            sb.Append("    else if(act==='setSub'){ subOn=(m.value!==undefined)?!!m.value:!subOn; renderSub(vid.currentTime); emitState(true); }\n");
            sb.Append("    else if(act==='setMotion'){ motionOff=!m.value; document.documentElement.classList.toggle('motion-off',motionOff); syncDmPlay(!vid.paused); }\n");
            sb.Append("    else if(act==='updateOverlays'){ applyOverlays(m.overlays||m); }\n");
            sb.Append("    else if(act==='prepareSwitch'){ resetMedia(); pendingSeek=0; }\n");
            sb.Append("    else if(act==='suspend'){ wasPlayingOnSuspend=!vid.paused; suspended=true; vid.pause(); syncDmPlay(false); }\n");
            sb.Append("    else if(act==='resume'){ suspended=false; if(wasPlayingOnSuspend){ wasPlayingOnSuspend=false; tryPlay(); } syncDmPlay(!vid.paused); }\n");
            sb.Append("    else if(act==='sync'){ emitState(true); }\n");
            sb.Append("  }); }\n");
            sb.Append("  post({type:'ready'});\n");
            sb.Append("})();\n</script>\n</body>\n</html>\n");
            return sb.ToString();
        }

        private static string BuildInlineHlsScriptTag()
        {
            try
            {
                string hlsPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ui", "vendor", "hls.min.js");
                if (File.Exists(hlsPath))
                {
                    string hlsText = Regex.Replace(File.ReadAllText(hlsPath, Encoding.UTF8), "</script", "<\\/script", RegexOptions.IgnoreCase);
                    return "<script>\n" + hlsText + "\n</script>\n";
                }
            }
            catch (Exception) { }
            return "";
        }

        public static string WriteTempPage(string mode)
        {
            string safeMode = string.Equals(mode, "mini", StringComparison.OrdinalIgnoreCase) ? "mini" : "cast";
            string dir = CoreSidecar.TempFolder;
            Directory.CreateDirectory(dir);
            string prefix = "video-surface-" + safeMode + "-";
            try
            {
                foreach (string stale in Directory.GetFiles(dir, prefix + "*.html"))
                {
                    try { File.Delete(stale); } catch (Exception) { }
                }
            }
            catch (Exception) { }
            string path = Path.Combine(dir, prefix + DateTime.UtcNow.Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture) + ".html");
            File.WriteAllText(path, BuildHtml(safeMode), new UTF8Encoding(false));
            return path;
        }

        public static void TryDeleteTempPage(string path)
        {
            if (string.IsNullOrEmpty(path)) return;
            try
            {
                if (File.Exists(path)) File.Delete(path);
            }
            catch (Exception) { }
        }
    }
}
