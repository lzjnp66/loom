using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Web.Script.Serialization;

namespace PenguinWall
{
    /// <summary>
    /// Loom 桌宠多格式皮肤导入器（严格 C# 5，零临时目录，零移动/删除用户文件）：
    /// 支持 skin.json 清单目录、Live2D .model3.json、OpenRig rig.json、动态 .gif/.webp 图片以及 .zip 压缩包流式直解。
    /// </summary>
    internal static class DesktopPetSkinImporter
    {
        private const int MaxZipEntries = 500;
        private const long MaxZipTotalBytes = 150L * 1024 * 1024;
        private const int CopyBufferSize = 65536;

        private static readonly string[] KnownStates = new string[]
        {
            "idle", "walk", "listen", "cheer", "happy", "drag"
        };

        public static bool ImportSkinFromPath(string sourcePath, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            if (string.IsNullOrEmpty(sourcePath))
            {
                error = "未选择有效的皮肤文件或目录";
                return false;
            }
            string full = "";
            try { full = Path.GetFullPath(sourcePath); }
            catch (Exception)
            {
                error = "皮肤路径格式无效";
                return false;
            }

            if (Directory.Exists(full))
            {
                return ImportFromDirectory(full, petDir, out importedId, out error);
            }
            if (!File.Exists(full))
            {
                error = "皮肤源文件或目录不存在";
                return false;
            }

            string fileName = Path.GetFileName(full);
            if (string.Equals(fileName, "skin.json", StringComparison.OrdinalIgnoreCase))
            {
                return ImportManifestFolder(Path.GetDirectoryName(full), petDir, out importedId, out error);
            }
            if (fileName.EndsWith(".model3.json", StringComparison.OrdinalIgnoreCase))
            {
                return ImportLive2DModelFile(full, petDir, out importedId, out error);
            }
            if (IsOpenRigFileName(fileName))
            {
                return ImportOpenRigFile(full, petDir, out importedId, out error);
            }
            if (fileName.EndsWith(".zip", StringComparison.OrdinalIgnoreCase))
            {
                return ImportZipArchive(full, petDir, out importedId, out error);
            }
            if (IsAnimatedExt(fileName))
            {
                return ImportAnimatedImageFile(full, petDir, out importedId, out error);
            }

            error = "不支持的皮肤文件格式（支持 skin.json、.model3.json、rig.json、.zip、.gif、.webp）";
            return false;
        }

        private static bool ImportFromDirectory(string sourceDir, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            string manifestPath = Path.Combine(sourceDir, "skin.json");
            if (File.Exists(manifestPath))
            {
                return ImportManifestFolder(sourceDir, petDir, out importedId, out error);
            }

            try
            {
                string[] topModels = Directory.GetFiles(sourceDir, "*.model3.json", SearchOption.TopDirectoryOnly);
                if (topModels.Length > 0)
                {
                    return ImportLive2DModelFile(topModels[0], petDir, out importedId, out error);
                }
                string[] subDirs = Directory.GetDirectories(sourceDir);
                for (int i = 0; i < subDirs.Length; i++)
                {
                    string[] subModels = Directory.GetFiles(subDirs[i], "*.model3.json", SearchOption.TopDirectoryOnly);
                    if (subModels.Length > 0)
                    {
                        return ImportLive2DModelFile(subModels[0], petDir, out importedId, out error);
                    }
                }

                string topRig = FindOpenRigFileInDir(sourceDir);
                if (topRig != null)
                {
                    return ImportOpenRigFile(topRig, petDir, out importedId, out error);
                }
                for (int i = 0; i < subDirs.Length; i++)
                {
                    string subRig = FindOpenRigFileInDir(subDirs[i]);
                    if (subRig != null)
                    {
                        return ImportOpenRigFile(subRig, petDir, out importedId, out error);
                    }
                }

                string[] gifs = Directory.GetFiles(sourceDir, "*.gif", SearchOption.TopDirectoryOnly);
                string[] webps = Directory.GetFiles(sourceDir, "*.webp", SearchOption.TopDirectoryOnly);
                List<string> anims = new List<string>();
                anims.AddRange(gifs);
                anims.AddRange(webps);
                if (anims.Count > 0)
                {
                    return ImportAnimatedImageFolder(sourceDir, anims, petDir, out importedId, out error);
                }
            }
            catch (Exception ex)
            {
                error = "扫描皮肤源目录失败：" + ex.Message;
                return false;
            }

            error = "所选目录缺少 skin.json、Live2D 模型（.model3.json）、OpenRig 模型（rig.json）或动态图（.gif/.webp）";
            return false;
        }

        private static bool ImportManifestFolder(string sourceDir, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            if (string.IsNullOrEmpty(sourceDir) || !Directory.Exists(sourceDir))
            {
                error = "皮肤源目录不存在";
                return false;
            }
            string manifestPath = Path.Combine(sourceDir, "skin.json");
            if (!File.Exists(manifestPath))
            {
                error = "所选目录缺少 skin.json";
                return false;
            }

            try
            {
                JavaScriptSerializer json = CreateJson();
                string raw = File.ReadAllText(manifestPath, new UTF8Encoding(false));
                Dictionary<string, object> root = json.Deserialize<Dictionary<string, object>>(raw);
                if (root == null)
                {
                    error = "skin.json 解析失败";
                    return false;
                }

                string folderFallback = Path.GetFileName(sourceDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                string id = DesktopPetPolicy.SanitizeSkinId(DesktopPetStore.StrPub(root, "id"));
                if (id.Length == 0) id = DesktopPetPolicy.BuildSafeSkinId(folderFallback, "skin");

                string renderer = (DesktopPetStore.StrPub(root, "renderer") ?? "spritesheet").Trim().ToLowerInvariant();
                if (renderer == "gif" || renderer == "image") renderer = "animated";
                if (renderer == "orig") renderer = "openrig";

                List<KeyValuePair<string, string>> filesToCopy = new List<KeyValuePair<string, string>>();
                if (renderer == "live2d")
                {
                    Dictionary<string, object> l2d = DesktopPetStore.Dict(root, "live2d");
                    string relModel = (DesktopPetStore.StrPub(l2d, "model") ?? "").Trim().Replace('\\', '/');
                    if (!DesktopPetStore.ValidateLive2DModelFiles(sourceDir, relModel, out error))
                    {
                        return false;
                    }
                    string fullModel;
                    DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, relModel, out fullModel);
                    filesToCopy.Add(new KeyValuePair<string, string>(relModel.Replace('/', Path.DirectorySeparatorChar), fullModel));

                    string modelText = File.ReadAllText(fullModel, new UTF8Encoding(false));
                    string modelRelDir = (Path.GetDirectoryName(relModel.Replace('/', Path.DirectorySeparatorChar)) ?? "").Replace('\\', '/');
                    List<string> reqPaths;
                    List<string> optPaths;
                    Dictionary<string, object> rawModel;
                    if (!DesktopPetStore.CollectLive2DReferences(modelText, modelRelDir, out reqPaths, out optPaths, out rawModel, out error))
                    {
                        return false;
                    }
                    AddUniqueDiskCopies(sourceDir, reqPaths, true, filesToCopy);
                    AddUniqueDiskCopies(sourceDir, optPaths, false, filesToCopy);
                }
                else if (renderer == "openrig")
                {
                    Dictionary<string, object> orig = DesktopPetStore.Dict(root, "openrig");
                    string relRig = (DesktopPetStore.StrPub(orig, "rig") ?? "").Trim().Replace('\\', '/');
                    if (!DesktopPetStore.ValidateOpenRigFiles(sourceDir, relRig, out error))
                    {
                        return false;
                    }
                    string fullRig;
                    DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, relRig, out fullRig);
                    filesToCopy.Add(new KeyValuePair<string, string>(relRig.Replace('/', Path.DirectorySeparatorChar), fullRig));

                    string rigText = File.ReadAllText(fullRig, new UTF8Encoding(false));
                    string rigRelDir = (Path.GetDirectoryName(relRig.Replace('/', Path.DirectorySeparatorChar)) ?? "").Replace('\\', '/');
                    List<string> reqPaths;
                    Dictionary<string, object> rawRig;
                    if (!DesktopPetStore.CollectOpenRigReferences(rigText, rigRelDir, out reqPaths, out rawRig, out error))
                    {
                        return false;
                    }
                    AddUniqueDiskCopies(sourceDir, reqPaths, true, filesToCopy);
                }
                else
                {
                    Dictionary<string, object> statesRaw = DesktopPetStore.Dict(root, "states");
                    if (statesRaw == null || statesRaw.Count == 0)
                    {
                        error = "skin.json 缺少有效的 states 动作定义";
                        return false;
                    }
                    foreach (KeyValuePair<string, object> kv in statesRaw)
                    {
                        Dictionary<string, object> sd = kv.Value as Dictionary<string, object>;
                        if (sd == null) continue;
                        string relSheet = (DesktopPetStore.StrPub(sd, "sheet") ?? "").Trim();
                        string fullSrc;
                        if (!DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, relSheet, out fullSrc) || !File.Exists(fullSrc))
                        {
                            error = "皮肤资源校验失败或缺失：" + relSheet;
                            return false;
                        }
                        filesToCopy.Add(new KeyValuePair<string, string>(relSheet.Replace('/', Path.DirectorySeparatorChar), fullSrc));
                    }
                    if (filesToCopy.Count == 0)
                    {
                        error = "skin.json 未包含有效的动作贴图";
                        return false;
                    }
                }

                CollectSiblingSfxWavs(sourceDir, filesToCopy);

                string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
                Directory.CreateDirectory(targetDir);
                string targetManifest = Path.Combine(targetDir, "skin.json");
                CopyFileSafe(manifestPath, targetManifest);
                for (int i = 0; i < filesToCopy.Count; i++)
                {
                    string dstFile = Path.Combine(targetDir, filesToCopy[i].Key);
                    CopyFileSafe(filesToCopy[i].Value, dstFile);
                }

                importedId = id;
                return true;
            }
            catch (Exception ex)
            {
                error = "导入皮肤失败：" + ex.Message;
                return false;
            }
        }

        private static bool ImportLive2DModelFile(string modelFilePath, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            try
            {
                string sourceDir = Path.GetDirectoryName(modelFilePath);
                string modelFileName = Path.GetFileName(modelFilePath);
                string displayName = StripModel3Suffix(modelFileName);
                if (displayName.Length == 0)
                {
                    displayName = Path.GetFileName((sourceDir ?? "").TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                }
                if (displayName.Length == 0) displayName = "Live2D Model";

                string modelText = File.ReadAllText(modelFilePath, new UTF8Encoding(false));
                List<string> reqPaths;
                List<string> optPaths;
                Dictionary<string, object> rawModel;
                if (!DesktopPetStore.CollectLive2DReferences(modelText, "", out reqPaths, out optPaths, out rawModel, out error))
                {
                    return false;
                }

                List<KeyValuePair<string, string>> modelCopies = new List<KeyValuePair<string, string>>();
                modelCopies.Add(new KeyValuePair<string, string>(
                    Path.Combine("model", modelFileName),
                    modelFilePath));

                for (int i = 0; i < reqPaths.Count; i++)
                {
                    string fullReq;
                    if (!DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, reqPaths[i], out fullReq) || !File.Exists(fullReq))
                    {
                        error = "Live2D 必需资源校验失败或缺失：" + reqPaths[i];
                        return false;
                    }
                    AddUniquePair(modelCopies,
                        Path.Combine("model", reqPaths[i].Replace('/', Path.DirectorySeparatorChar)),
                        fullReq);
                }
                for (int i = 0; i < optPaths.Count; i++)
                {
                    string fullOpt;
                    if (!DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, optPaths[i], out fullOpt))
                    {
                        error = "Live2D 可选资源路径不安全：" + optPaths[i];
                        return false;
                    }
                    if (File.Exists(fullOpt))
                    {
                        AddUniquePair(modelCopies,
                            Path.Combine("model", optPaths[i].Replace('/', Path.DirectorySeparatorChar)),
                            fullOpt);
                    }
                }
                CollectSiblingSfxWavs(sourceDir, modelCopies);

                string id = DesktopPetPolicy.BuildSafeSkinId(displayName, "l2d");
                string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
                Directory.CreateDirectory(targetDir);

                for (int i = 0; i < modelCopies.Count; i++)
                {
                    CopyFileSafe(modelCopies[i].Value, Path.Combine(targetDir, modelCopies[i].Key));
                }

                string relModel = "model/" + modelFileName;
                Dictionary<string, object> skinManifest = BuildLive2DSkinManifest(id, displayName, relModel, rawModel);
                WriteJsonFile(Path.Combine(targetDir, "skin.json"), skinManifest);

                importedId = id;
                return true;
            }
            catch (Exception ex)
            {
                error = "导入 Live2D 模型失败：" + ex.Message;
                return false;
            }
        }

        private static bool ImportOpenRigFile(string rigFilePath, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            try
            {
                string sourceDir = Path.GetDirectoryName(rigFilePath);
                string rigText = File.ReadAllText(rigFilePath, new UTF8Encoding(false));
                List<string> reqPaths;
                Dictionary<string, object> rawRig;
                if (!DesktopPetStore.CollectOpenRigReferences(rigText, "", out reqPaths, out rawRig, out error))
                {
                    return false;
                }

                Dictionary<string, object> meta = DesktopPetStore.Dict(rawRig, "meta");
                string displayName = (DesktopPetStore.StrPub(meta, "name") ?? "").Trim();
                if (displayName.Length == 0)
                {
                    displayName = Path.GetFileName((sourceDir ?? "").TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                }
                if (displayName.Length == 0) displayName = "OpenRig Model";

                List<KeyValuePair<string, string>> copies = new List<KeyValuePair<string, string>>();
                copies.Add(new KeyValuePair<string, string>(Path.Combine("model", "rig.json"), rigFilePath));
                for (int i = 0; i < reqPaths.Count; i++)
                {
                    string fullReq;
                    if (!DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, reqPaths[i], out fullReq) || !File.Exists(fullReq))
                    {
                        error = "OpenRig 必需资源校验失败或缺失：" + reqPaths[i];
                        return false;
                    }
                    AddUniquePair(copies, Path.Combine("model", reqPaths[i].Replace('/', Path.DirectorySeparatorChar)), fullReq);
                }
                CollectSiblingSfxWavs(sourceDir, copies);

                string id = DesktopPetPolicy.BuildSafeSkinId(displayName, "orig");
                string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
                Directory.CreateDirectory(targetDir);
                for (int i = 0; i < copies.Count; i++)
                {
                    CopyFileSafe(copies[i].Value, Path.Combine(targetDir, copies[i].Key));
                }

                WriteJsonFile(Path.Combine(targetDir, "skin.json"), BuildOpenRigSkinManifest(id, displayName, "model/rig.json", rawRig));
                importedId = id;
                return true;
            }
            catch (Exception ex)
            {
                error = "导入 OpenRig 模型失败：" + ex.Message;
                return false;
            }
        }

        private static bool ImportAnimatedImageFile(string imagePath, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            try
            {
                string sourceDir = Path.GetDirectoryName(imagePath);
                string stem = Path.GetFileNameWithoutExtension(imagePath) ?? "";
                string ext = (Path.GetExtension(imagePath) ?? "").ToLowerInvariant();
                if (!IsAnimatedExt(ext))
                {
                    error = "动态图仅支持 .gif 或 .webp 格式";
                    return false;
                }

                Dictionary<string, string> stateFiles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                string displayName = stem;
                if (string.Equals(stem, "idle", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrEmpty(sourceDir))
                {
                    string folderName = Path.GetFileName(sourceDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                    if (!string.IsNullOrEmpty(folderName)) displayName = folderName;
                    for (int i = 0; i < KnownStates.Length; i++)
                    {
                        string st = KnownStates[i];
                        string gifCand = Path.Combine(sourceDir, st + ".gif");
                        string webpCand = Path.Combine(sourceDir, st + ".webp");
                        if (File.Exists(gifCand)) stateFiles[st] = gifCand;
                        else if (File.Exists(webpCand)) stateFiles[st] = webpCand;
                    }
                    stateFiles["idle"] = imagePath;
                }
                else
                {
                    stateFiles["idle"] = imagePath;
                }

                if (string.IsNullOrEmpty(displayName)) displayName = "Animated Pet";
                string id = DesktopPetPolicy.BuildSafeSkinId(displayName, "gif");
                string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
                Directory.CreateDirectory(targetDir);

                Dictionary<string, object> statesObj = new Dictionary<string, object>();
                foreach (KeyValuePair<string, string> kv in stateFiles)
                {
                    string stExt = (Path.GetExtension(kv.Value) ?? ".gif").ToLowerInvariant();
                    string relSheet = "sprites/" + kv.Key.ToLowerInvariant() + stExt;
                    CopyFileSafe(kv.Value, Path.Combine(targetDir, relSheet.Replace('/', Path.DirectorySeparatorChar)));
                    Dictionary<string, object> stInfo = new Dictionary<string, object>();
                    stInfo["sheet"] = relSheet;
                    stInfo["frames"] = 1;
                    stInfo["fps"] = 1;
                    stInfo["loop"] = true;
                    statesObj[kv.Key.ToLowerInvariant()] = stInfo;
                }

                Dictionary<string, object> manifest = BuildAnimatedSkinManifest(id, displayName, statesObj);
                WriteJsonFile(Path.Combine(targetDir, "skin.json"), manifest);
                importedId = id;
                return true;
            }
            catch (Exception ex)
            {
                error = "导入动态图皮肤失败：" + ex.Message;
                return false;
            }
        }

        private static bool ImportAnimatedImageFolder(string sourceDir, List<string> animFiles, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            try
            {
                Dictionary<string, string> stateFiles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                for (int i = 0; i < animFiles.Count; i++)
                {
                    string stem = (Path.GetFileNameWithoutExtension(animFiles[i]) ?? "").Trim().ToLowerInvariant();
                    for (int s = 0; s < KnownStates.Length; s++)
                    {
                        if (stem == KnownStates[s] && !stateFiles.ContainsKey(stem))
                        {
                            stateFiles[stem] = animFiles[i];
                        }
                    }
                }
                if (!stateFiles.ContainsKey("idle"))
                {
                    stateFiles["idle"] = animFiles[0];
                }
                string displayName = Path.GetFileName(sourceDir.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
                if (string.IsNullOrEmpty(displayName)) displayName = "Animated Pet";
                string id = DesktopPetPolicy.BuildSafeSkinId(displayName, "gif");
                string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
                Directory.CreateDirectory(targetDir);

                Dictionary<string, object> statesObj = new Dictionary<string, object>();
                foreach (KeyValuePair<string, string> kv in stateFiles)
                {
                    string stExt = (Path.GetExtension(kv.Value) ?? ".gif").ToLowerInvariant();
                    string relSheet = "sprites/" + kv.Key + stExt;
                    CopyFileSafe(kv.Value, Path.Combine(targetDir, relSheet.Replace('/', Path.DirectorySeparatorChar)));
                    Dictionary<string, object> stInfo = new Dictionary<string, object>();
                    stInfo["sheet"] = relSheet;
                    stInfo["frames"] = 1;
                    stInfo["fps"] = 1;
                    stInfo["loop"] = true;
                    statesObj[kv.Key] = stInfo;
                }

                WriteJsonFile(Path.Combine(targetDir, "skin.json"), BuildAnimatedSkinManifest(id, displayName, statesObj));
                importedId = id;
                return true;
            }
            catch (Exception ex)
            {
                error = "导入动态图目录失败：" + ex.Message;
                return false;
            }
        }

        private static bool ImportZipArchive(string zipPath, string petDir, out string importedId, out string error)
        {
            importedId = "";
            error = "";
            Encoding enc = Encoding.UTF8;
            bool needGbkRetry = false;

            if (!TryImportZipWithEncoding(zipPath, petDir, enc, out needGbkRetry, out importedId, out error))
            {
                if (!needGbkRetry) return false;
                Encoding fallbackEnc = GetGbkEncoding();
                return TryImportZipWithEncoding(zipPath, petDir, fallbackEnc, out needGbkRetry, out importedId, out error);
            }
            return true;
        }

        private static bool TryImportZipWithEncoding(
            string zipPath,
            string petDir,
            Encoding enc,
            out bool shouldRetryGbk,
            out string importedId,
            out string error)
        {
            shouldRetryGbk = false;
            importedId = "";
            error = "";
            try
            {
                using (FileStream fs = new FileStream(zipPath, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (ZipArchive zip = new ZipArchive(fs, ZipArchiveMode.Read, false, enc))
                {
                    Dictionary<string, ZipArchiveEntry> entryMap =
                        new Dictionary<string, ZipArchiveEntry>(StringComparer.OrdinalIgnoreCase);
                    List<string> allRelPaths = new List<string>();
                    long totalDeclared = 0;

                    foreach (ZipArchiveEntry entry in zip.Entries)
                    {
                        if (string.IsNullOrEmpty(entry.Name)) continue;
                        if (enc == Encoding.UTF8 && entry.FullName.IndexOf('\uFFFD') >= 0)
                        {
                            shouldRetryGbk = true;
                            return false;
                        }
                        string normRel;
                        if (!DesktopPetPolicy.IsSafeZipEntryPath(entry.FullName, out normRel))
                        {
                            error = "压缩包包含不安全路径（已拦截）：" + entry.FullName;
                            return false;
                        }
                        totalDeclared += Math.Max(0L, entry.Length);
                        if (allRelPaths.Count >= MaxZipEntries)
                        {
                            error = "压缩包条目数量超过安全上限（" + MaxZipEntries + "）";
                            return false;
                        }
                        if (totalDeclared > MaxZipTotalBytes)
                        {
                            error = "压缩包解压体积超过安全上限（150 MB）";
                            return false;
                        }
                        if (!entryMap.ContainsKey(normRel))
                        {
                            entryMap[normRel] = entry;
                            allRelPaths.Add(normRel);
                        }
                    }

                    if (allRelPaths.Count == 0)
                    {
                        error = "压缩包内没有可用文件";
                        return false;
                    }

                    string bestSkinJson = FindShallowestMatch(allRelPaths, delegate(string p)
                    {
                        return string.Equals(GetRelFileName(p), "skin.json", StringComparison.OrdinalIgnoreCase);
                    });
                    if (bestSkinJson != null)
                    {
                        return ExtractManifestFromZip(entryMap, bestSkinJson, zipPath, petDir, out importedId, out error);
                    }

                    string bestModel3 = FindShallowestMatch(allRelPaths, delegate(string p)
                    {
                        return p.EndsWith(".model3.json", StringComparison.OrdinalIgnoreCase);
                    });
                    if (bestModel3 != null)
                    {
                        return ExtractLive2DFromZip(entryMap, bestModel3, zipPath, petDir, out importedId, out error);
                    }

                    string bestOpenRig = FindShallowestMatch(allRelPaths, delegate(string p)
                    {
                        return IsOpenRigFileName(GetRelFileName(p));
                    });
                    if (bestOpenRig != null)
                    {
                        return ExtractOpenRigFromZip(entryMap, bestOpenRig, zipPath, petDir, out importedId, out error);
                    }

                    string bestAnimDir = FindShallowestAnimDir(allRelPaths);
                    if (bestAnimDir != null)
                    {
                        return ExtractAnimatedFromZip(entryMap, allRelPaths, bestAnimDir, zipPath, petDir, out importedId, out error);
                    }

                    error = "压缩包内未找到 skin.json、Live2D 模型（.model3.json）、OpenRig 模型（rig.json）或动态图（.gif/.webp）";
                    return false;
                }
            }
            catch (InvalidDataException)
            {
                error = "无法解析压缩包，请确认是有效的 .zip 文件";
                return false;
            }
            catch (Exception ex)
            {
                error = "导入皮肤压缩包失败：" + ex.Message;
                return false;
            }
        }

        private static bool ExtractManifestFromZip(
            Dictionary<string, ZipArchiveEntry> entryMap,
            string skinJsonRel,
            string zipPath,
            string petDir,
            out string importedId,
            out string error)
        {
            importedId = "";
            error = "";
            string rootPrefix = GetRelDir(skinJsonRel);
            string rawText = ReadZipEntryText(entryMap[skinJsonRel]);
            Dictionary<string, object> root = CreateJson().Deserialize<Dictionary<string, object>>(rawText);
            if (root == null)
            {
                error = "压缩包内 skin.json 解析失败";
                return false;
            }

            string fallbackName = rootPrefix.Length > 0
                ? GetRelFileName(rootPrefix)
                : (Path.GetFileNameWithoutExtension(zipPath) ?? "skin");
            string id = DesktopPetPolicy.SanitizeSkinId(DesktopPetStore.StrPub(root, "id"));
            if (id.Length == 0) id = DesktopPetPolicy.BuildSafeSkinId(fallbackName, "skin");

            string renderer = (DesktopPetStore.StrPub(root, "renderer") ?? "spritesheet").Trim().ToLowerInvariant();
            if (renderer == "gif" || renderer == "image") renderer = "animated";
            if (renderer == "orig") renderer = "openrig";

            List<KeyValuePair<string, ZipArchiveEntry>> plan = new List<KeyValuePair<string, ZipArchiveEntry>>();
            plan.Add(new KeyValuePair<string, ZipArchiveEntry>("skin.json", entryMap[skinJsonRel]));

            if (renderer == "live2d")
            {
                Dictionary<string, object> l2d = DesktopPetStore.Dict(root, "live2d");
                string relModel = (DesktopPetStore.StrPub(l2d, "model") ?? "").Trim().Replace('\\', '/');
                string zipModelKey = DesktopPetStore.CombineRelPath(rootPrefix, relModel);
                ZipArchiveEntry modelEntry;
                if (!relModel.EndsWith(".model3.json", StringComparison.OrdinalIgnoreCase)
                    || !DesktopPetPolicy.IsAllowedSkinAssetExtension(relModel)
                    || !entryMap.TryGetValue(zipModelKey, out modelEntry))
                {
                    error = "压缩包内缺少有效的 Live2D model3.json：" + relModel;
                    return false;
                }
                plan.Add(new KeyValuePair<string, ZipArchiveEntry>(relModel, modelEntry));

                string modelText = ReadZipEntryText(modelEntry);
                string modelRelDir = GetRelDir(relModel);
                List<string> reqPaths;
                List<string> optPaths;
                Dictionary<string, object> rawModel;
                if (!DesktopPetStore.CollectLive2DReferences(modelText, modelRelDir, out reqPaths, out optPaths, out rawModel, out error))
                {
                    return false;
                }
                if (!QueueZipAssets(entryMap, rootPrefix, reqPaths, true, "", plan, out error)) return false;
                if (!QueueZipAssets(entryMap, rootPrefix, optPaths, false, "", plan, out error)) return false;
            }
            else if (renderer == "openrig")
            {
                Dictionary<string, object> orig = DesktopPetStore.Dict(root, "openrig");
                string relRig = (DesktopPetStore.StrPub(orig, "rig") ?? "").Trim().Replace('\\', '/');
                string zipRigKey = DesktopPetStore.CombineRelPath(rootPrefix, relRig);
                ZipArchiveEntry rigEntry;
                if (!relRig.EndsWith(".json", StringComparison.OrdinalIgnoreCase)
                    || !DesktopPetPolicy.IsAllowedSkinAssetExtension(relRig)
                    || !entryMap.TryGetValue(zipRigKey, out rigEntry))
                {
                    error = "压缩包内缺少有效的 OpenRig rig.json：" + relRig;
                    return false;
                }
                plan.Add(new KeyValuePair<string, ZipArchiveEntry>(relRig, rigEntry));

                string rigText = ReadZipEntryText(rigEntry);
                string rigRelDir = GetRelDir(relRig);
                List<string> reqPaths;
                Dictionary<string, object> rawRig;
                if (!DesktopPetStore.CollectOpenRigReferences(rigText, rigRelDir, out reqPaths, out rawRig, out error))
                {
                    return false;
                }
                if (!QueueZipAssets(entryMap, rootPrefix, reqPaths, true, "", plan, out error)) return false;
            }
            else
            {
                Dictionary<string, object> statesRaw = DesktopPetStore.Dict(root, "states");
                if (statesRaw == null || statesRaw.Count == 0)
                {
                    error = "压缩包内 skin.json 缺少 states 动作定义";
                    return false;
                }
                foreach (KeyValuePair<string, object> kv in statesRaw)
                {
                    Dictionary<string, object> sd = kv.Value as Dictionary<string, object>;
                    if (sd == null) continue;
                    string relSheet = (DesktopPetStore.StrPub(sd, "sheet") ?? "").Trim().Replace('\\', '/');
                    string zipKey = DesktopPetStore.CombineRelPath(rootPrefix, relSheet);
                    ZipArchiveEntry entry;
                    if (!DesktopPetPolicy.IsAllowedSkinAssetExtension(relSheet) || !entryMap.TryGetValue(zipKey, out entry))
                    {
                        error = "压缩包内缺少或不允许的动作资源：" + relSheet;
                        return false;
                    }
                    string safeCheck;
                    if (!DesktopPetPolicy.IsSafeZipEntryPath(relSheet, out safeCheck))
                    {
                        error = "skin.json 引用了不安全的相对路径：" + relSheet;
                        return false;
                    }
                    plan.Add(new KeyValuePair<string, ZipArchiveEntry>(safeCheck, entry));
                }
            }

            QueueZipSfxWavs(entryMap, rootPrefix, plan);

            string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
            Directory.CreateDirectory(targetDir);
            if (!FlushZipPlan(plan, targetDir, out error)) return false;

            importedId = id;
            return true;
        }

        private static bool ExtractLive2DFromZip(
            Dictionary<string, ZipArchiveEntry> entryMap,
            string model3Rel,
            string zipPath,
            string petDir,
            out string importedId,
            out string error)
        {
            importedId = "";
            error = "";
            string rootPrefix = GetRelDir(model3Rel);
            string modelFileName = GetRelFileName(model3Rel);
            string displayName = StripModel3Suffix(modelFileName);
            if (displayName.Length == 0)
            {
                displayName = rootPrefix.Length > 0 ? GetRelFileName(rootPrefix) : (Path.GetFileNameWithoutExtension(zipPath) ?? "Live2D Model");
            }

            string modelText = ReadZipEntryText(entryMap[model3Rel]);
            List<string> reqPaths;
            List<string> optPaths;
            Dictionary<string, object> rawModel;
            if (!DesktopPetStore.CollectLive2DReferences(modelText, "", out reqPaths, out optPaths, out rawModel, out error))
            {
                return false;
            }

            List<KeyValuePair<string, ZipArchiveEntry>> plan = new List<KeyValuePair<string, ZipArchiveEntry>>();
            plan.Add(new KeyValuePair<string, ZipArchiveEntry>("model/" + modelFileName, entryMap[model3Rel]));
            if (!QueueZipAssets(entryMap, rootPrefix, reqPaths, true, "model", plan, out error)) return false;
            if (!QueueZipAssets(entryMap, rootPrefix, optPaths, false, "model", plan, out error)) return false;
            QueueZipSfxWavs(entryMap, rootPrefix, plan);

            string id = DesktopPetPolicy.BuildSafeSkinId(displayName, "l2d");
            string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
            Directory.CreateDirectory(targetDir);
            if (!FlushZipPlan(plan, targetDir, out error)) return false;

            Dictionary<string, object> manifest = BuildLive2DSkinManifest(id, displayName, "model/" + modelFileName, rawModel);
            WriteJsonFile(Path.Combine(targetDir, "skin.json"), manifest);

            importedId = id;
            return true;
        }

        private static bool ExtractOpenRigFromZip(
            Dictionary<string, ZipArchiveEntry> entryMap,
            string rigRel,
            string zipPath,
            string petDir,
            out string importedId,
            out string error)
        {
            importedId = "";
            error = "";
            string rootPrefix = GetRelDir(rigRel);
            string rigText = ReadZipEntryText(entryMap[rigRel]);
            List<string> reqPaths;
            Dictionary<string, object> rawRig;
            if (!DesktopPetStore.CollectOpenRigReferences(rigText, "", out reqPaths, out rawRig, out error))
            {
                return false;
            }

            Dictionary<string, object> meta = DesktopPetStore.Dict(rawRig, "meta");
            string displayName = (DesktopPetStore.StrPub(meta, "name") ?? "").Trim();
            if (displayName.Length == 0)
            {
                displayName = rootPrefix.Length > 0
                    ? GetRelFileName(rootPrefix)
                    : (Path.GetFileNameWithoutExtension(zipPath) ?? "OpenRig Model");
            }

            List<KeyValuePair<string, ZipArchiveEntry>> plan = new List<KeyValuePair<string, ZipArchiveEntry>>();
            plan.Add(new KeyValuePair<string, ZipArchiveEntry>("model/rig.json", entryMap[rigRel]));
            if (!QueueZipAssets(entryMap, rootPrefix, reqPaths, true, "model", plan, out error)) return false;
            QueueZipSfxWavs(entryMap, rootPrefix, plan);

            string id = DesktopPetPolicy.BuildSafeSkinId(displayName, "orig");
            string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
            Directory.CreateDirectory(targetDir);
            if (!FlushZipPlan(plan, targetDir, out error)) return false;

            WriteJsonFile(Path.Combine(targetDir, "skin.json"), BuildOpenRigSkinManifest(id, displayName, "model/rig.json", rawRig));
            importedId = id;
            return true;
        }

        private static bool ExtractAnimatedFromZip(
            Dictionary<string, ZipArchiveEntry> entryMap,
            List<string> allRelPaths,
            string animDir,
            string zipPath,
            string petDir,
            out string importedId,
            out string error)
        {
            importedId = "";
            error = "";
            List<string> candidates = new List<string>();
            for (int i = 0; i < allRelPaths.Count; i++)
            {
                string p = allRelPaths[i];
                if (string.Equals(GetRelDir(p), animDir, StringComparison.OrdinalIgnoreCase) && IsAnimatedExt(p))
                {
                    candidates.Add(p);
                }
            }
            if (candidates.Count == 0)
            {
                error = "压缩包内未找到可用动态图";
                return false;
            }

            Dictionary<string, string> stateMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < candidates.Count; i++)
            {
                string stem = (Path.GetFileNameWithoutExtension(GetRelFileName(candidates[i])) ?? "").Trim().ToLowerInvariant();
                for (int s = 0; s < KnownStates.Length; s++)
                {
                    if (stem == KnownStates[s] && !stateMap.ContainsKey(stem))
                    {
                        stateMap[stem] = candidates[i];
                    }
                }
            }
            if (!stateMap.ContainsKey("idle")) stateMap["idle"] = candidates[0];

            string displayName = animDir.Length > 0
                ? GetRelFileName(animDir)
                : (Path.GetFileNameWithoutExtension(zipPath) ?? "Animated Pet");
            string id = DesktopPetPolicy.BuildSafeSkinId(displayName, "gif");
            string targetDir = Path.Combine(DesktopPetStore.DefaultSkinsDir(petDir), id);
            Directory.CreateDirectory(targetDir);

            List<KeyValuePair<string, ZipArchiveEntry>> plan = new List<KeyValuePair<string, ZipArchiveEntry>>();
            Dictionary<string, object> statesObj = new Dictionary<string, object>();
            foreach (KeyValuePair<string, string> kv in stateMap)
            {
                string ext = (Path.GetExtension(GetRelFileName(kv.Value)) ?? ".gif").ToLowerInvariant();
                string relSheet = "sprites/" + kv.Key + ext;
                plan.Add(new KeyValuePair<string, ZipArchiveEntry>(relSheet, entryMap[kv.Value]));
                Dictionary<string, object> stInfo = new Dictionary<string, object>();
                stInfo["sheet"] = relSheet;
                stInfo["frames"] = 1;
                stInfo["fps"] = 1;
                stInfo["loop"] = true;
                statesObj[kv.Key] = stInfo;
            }
            if (!FlushZipPlan(plan, targetDir, out error)) return false;

            WriteJsonFile(Path.Combine(targetDir, "skin.json"), BuildAnimatedSkinManifest(id, displayName, statesObj));
            importedId = id;
            return true;
        }

        private static bool QueueZipAssets(
            Dictionary<string, ZipArchiveEntry> entryMap,
            string rootPrefix,
            List<string> relPaths,
            bool required,
            string targetPrefix,
            List<KeyValuePair<string, ZipArchiveEntry>> plan,
            out string error)
        {
            error = "";
            for (int i = 0; i < relPaths.Count; i++)
            {
                string safeRel;
                if (!DesktopPetPolicy.IsSafeZipEntryPath(relPaths[i], out safeRel)
                    || !DesktopPetPolicy.IsAllowedSkinAssetExtension(safeRel))
                {
                    error = "模型引用了不安全或不支持的文件：" + relPaths[i];
                    return false;
                }
                string zipKey = DesktopPetStore.CombineRelPath(rootPrefix, safeRel);
                ZipArchiveEntry entry;
                if (!entryMap.TryGetValue(zipKey, out entry))
                {
                    if (required)
                    {
                        error = "压缩包缺少模型必需资源：" + safeRel;
                        return false;
                    }
                    continue;
                }
                string dstRel = DesktopPetStore.CombineRelPath(targetPrefix, safeRel);
                AddUniqueZipPlan(plan, dstRel, entry);
            }
            return true;
        }

        private static void QueueZipSfxWavs(
            Dictionary<string, ZipArchiveEntry> entryMap,
            string rootPrefix,
            List<KeyValuePair<string, ZipArchiveEntry>> plan)
        {
            string sfxPrefix = DesktopPetStore.CombineRelPath(rootPrefix, "sfx") + "/";
            foreach (KeyValuePair<string, ZipArchiveEntry> kv in entryMap)
            {
                if (!kv.Key.StartsWith(sfxPrefix, StringComparison.OrdinalIgnoreCase)) continue;
                string subName = kv.Key.Substring(sfxPrefix.Length);
                if (subName.IndexOf('/') >= 0) continue;
                if (!subName.EndsWith(".wav", StringComparison.OrdinalIgnoreCase)) continue;
                AddUniqueZipPlan(plan, "sfx/" + subName, kv.Value);
            }
        }

        private static bool FlushZipPlan(
            List<KeyValuePair<string, ZipArchiveEntry>> plan,
            string targetDir,
            out string error)
        {
            error = "";
            long totalWritten = 0;
            byte[] buf = new byte[CopyBufferSize];
            string dirFull = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string dirPrefix = dirFull + Path.DirectorySeparatorChar;

            for (int i = 0; i < plan.Count; i++)
            {
                string relNative = plan[i].Key.Replace('/', Path.DirectorySeparatorChar);
                string dstFull = Path.GetFullPath(Path.Combine(dirFull, relNative));
                if (!dstFull.StartsWith(dirPrefix, StringComparison.OrdinalIgnoreCase))
                {
                    error = "解压目标路径越界：" + plan[i].Key;
                    return false;
                }
                string parent = Path.GetDirectoryName(dstFull);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);

                using (Stream src = plan[i].Value.Open())
                using (FileStream dst = new FileStream(dstFull, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    int read;
                    while ((read = src.Read(buf, 0, buf.Length)) > 0)
                    {
                        totalWritten += read;
                        if (totalWritten > MaxZipTotalBytes)
                        {
                            error = "压缩包实际解压体积超过安全上限（150 MB）";
                            return false;
                        }
                        dst.Write(buf, 0, read);
                    }
                }
            }
            return true;
        }

        private static Dictionary<string, object> BuildLive2DSkinManifest(
            string id,
            string displayName,
            string relModelPath,
            Dictionary<string, object> rawModel)
        {
            Dictionary<string, object> root = new Dictionary<string, object>();
            root["id"] = id;
            root["name"] = displayName;
            root["version"] = "1.0.0";
            root["author"] = "";
            root["renderer"] = "live2d";
            root["hitBox"] = MakeRectDict(34, 72, 172, 200);

            Dictionary<string, object> l2d = new Dictionary<string, object>();
            l2d["model"] = relModelPath.Replace('\\', '/');
            l2d["scale"] = 1.0;
            l2d["offsetX"] = 0;
            l2d["offsetY"] = 0;
            l2d["gazeTracking"] = true;
            l2d["lipSync"] = true;
            l2d["motionMap"] = InferMotionMap(rawModel);
            l2d["expressionMap"] = InferExpressionMap(rawModel);
            root["live2d"] = l2d;
            return root;
        }

        private static Dictionary<string, object> BuildOpenRigSkinManifest(
            string id,
            string displayName,
            string relRigPath,
            Dictionary<string, object> rawRig)
        {
            Dictionary<string, object> root = new Dictionary<string, object>();
            root["id"] = id;
            root["name"] = displayName;
            root["version"] = "1.0.0";
            root["author"] = "";
            root["renderer"] = "openrig";
            root["hitBox"] = MakeRectDict(34, 72, 172, 200);

            Dictionary<string, object> orig = new Dictionary<string, object>();
            orig["rig"] = relRigPath.Replace('\\', '/');
            orig["scale"] = 1.0;
            orig["offsetX"] = 0;
            orig["offsetY"] = 0;
            orig["gazeTracking"] = true;
            orig["lipSync"] = true;
            orig["useAtlas"] = true;
            orig["presetMap"] = InferOpenRigPresetMap(rawRig);
            root["openrig"] = orig;
            return root;
        }

        private static Dictionary<string, object> InferOpenRigPresetMap(Dictionary<string, object> rawRig)
        {
            Dictionary<string, object> map = new Dictionary<string, object>();
            Dictionary<string, object> presets = DesktopPetStore.Dict(rawRig, "presets");
            if (presets == null || presets.Count == 0) return map;

            List<string> keys = new List<string>(presets.Keys);
            string idle = PickGroup(keys, new string[] { "default", "idle" }, "");
            if (idle.Length > 0)
            {
                map["idle"] = idle;
                map["listen"] = PickGroup(keys, new string[] { "listen", "music", "default", "idle" }, idle);
                map["walk"] = PickGroup(keys, new string[] { "walk", "move", "default", "idle" }, idle);
            }
            string happy = PickGroup(keys, new string[] { "smile", "happy", "joy", "cheer", "wave" }, "");
            if (happy.Length > 0) map["happy"] = happy;
            string cheer = PickGroup(keys, new string[] { "wave", "cheer", "excited", "happy", "smile" }, happy);
            if (cheer.Length > 0) map["cheer"] = cheer;
            string drag = PickGroup(keys, new string[] { "shy", "surprised", "panic", "shock", "angry", "blink" }, "");
            if (drag.Length > 0) map["drag"] = drag;
            string talk = PickGroup(keys, new string[] { "talk", "speak", "smile", "happy" }, "");
            if (talk.Length > 0) map["talk"] = talk;
            return map;
        }

        private static Dictionary<string, object> BuildAnimatedSkinManifest(
            string id,
            string displayName,
            Dictionary<string, object> statesObj)
        {
            Dictionary<string, object> root = new Dictionary<string, object>();
            root["id"] = id;
            root["name"] = displayName;
            root["version"] = "1.0.0";
            root["author"] = "";
            root["renderer"] = "animated";
            root["hitBox"] = MakeRectDict(36, 86, 168, 184);

            Dictionary<string, object> display = new Dictionary<string, object>();
            display["scale"] = 1.0;
            display["offsetX"] = 0;
            display["offsetY"] = 0;
            root["display"] = display;
            root["states"] = statesObj;
            return root;
        }

        private static Dictionary<string, object> InferMotionMap(Dictionary<string, object> rawModel)
        {
            Dictionary<string, object> map = new Dictionary<string, object>();
            Dictionary<string, object> refs = DesktopPetStore.Dict(rawModel, "FileReferences");
            Dictionary<string, object> motions = DesktopPetStore.Dict(refs, "Motions");
            if (motions == null || motions.Count == 0) return map;

            List<string> groups = new List<string>(motions.Keys);
            string idleGroup = PickGroup(groups, new string[] { "idle" }, groups[0]);
            if (idleGroup.Length > 0)
            {
                map["idle"] = idleGroup;
                map["listen"] = PickGroup(groups, new string[] { "listen", "music", "idle" }, idleGroup);
                map["walk"] = PickGroup(groups, new string[] { "walk", "move", "idle" }, idleGroup);
            }
            string happyGroup = PickGroup(groups, new string[] { "taphead", "head", "flickhead", "happy", "smile", "tap" }, "");
            if (happyGroup.Length > 0) map["happy"] = happyGroup;
            string cheerGroup = PickGroup(groups, new string[] { "tapbody", "cheer", "flick", "tap", "body" }, happyGroup);
            if (cheerGroup.Length > 0) map["cheer"] = cheerGroup;
            string dragGroup = PickGroup(groups, new string[] { "shake", "drag", "flickdown", "tapbody" }, "");
            if (dragGroup.Length > 0) map["drag"] = dragGroup;
            return map;
        }

        private static Dictionary<string, object> InferExpressionMap(Dictionary<string, object> rawModel)
        {
            Dictionary<string, object> map = new Dictionary<string, object>();
            Dictionary<string, object> refs = DesktopPetStore.Dict(rawModel, "FileReferences");
            List<Dictionary<string, object>> exprs = DesktopPetStore.DictList(refs, "Expressions");
            if (exprs.Count == 0) return map;

            List<string> names = new List<string>();
            for (int i = 0; i < exprs.Count; i++)
            {
                string n = (DesktopPetStore.StrPub(exprs[i], "Name") ?? "").Trim();
                if (n.Length > 0) names.Add(n);
            }
            string happy = PickGroup(names, new string[] { "happy", "smile", "joy", "laugh", "fun" }, "");
            if (happy.Length > 0) map["happy"] = happy;
            string cheer = PickGroup(names, new string[] { "cheer", "excited", "star", "wink", "happy", "smile" }, happy);
            if (cheer.Length > 0) map["cheer"] = cheer;
            string drag = PickGroup(names, new string[] { "surprised", "shock", "angry", "shy", "panic" }, "");
            if (drag.Length > 0) map["drag"] = drag;
            return map;
        }

        private static string PickGroup(List<string> available, string[] hints, string fallback)
        {
            for (int h = 0; h < hints.Length; h++)
            {
                string hint = hints[h];
                for (int i = 0; i < available.Count; i++)
                {
                    string norm = available[i].Replace("_", "").Replace("-", "").Replace(" ", "").ToLowerInvariant();
                    if (norm == hint) return available[i];
                }
            }
            for (int h = 0; h < hints.Length; h++)
            {
                string hint = hints[h];
                for (int i = 0; i < available.Count; i++)
                {
                    string norm = available[i].Replace("_", "").Replace("-", "").Replace(" ", "").ToLowerInvariant();
                    if (norm.IndexOf(hint, StringComparison.Ordinal) >= 0) return available[i];
                }
            }
            return fallback;
        }

        private static Dictionary<string, object> MakeRectDict(int x, int y, int w, int h)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["x"] = x;
            d["y"] = y;
            d["w"] = w;
            d["h"] = h;
            return d;
        }

        private static void CollectSiblingSfxWavs(string sourceDir, List<KeyValuePair<string, string>> copies)
        {
            if (string.IsNullOrEmpty(sourceDir)) return;
            string sfxSrcDir = Path.Combine(sourceDir, "sfx");
            if (!Directory.Exists(sfxSrcDir)) return;
            string[] wavs = Directory.GetFiles(sfxSrcDir, "*.wav", SearchOption.TopDirectoryOnly);
            for (int i = 0; i < wavs.Length; i++)
            {
                string relWav = Path.Combine("sfx", Path.GetFileName(wavs[i]));
                string fullWav;
                if (DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, relWav, out fullWav) && File.Exists(fullWav))
                {
                    AddUniquePair(copies, relWav, fullWav);
                }
            }
        }

        private static void AddUniqueDiskCopies(
            string sourceDir,
            List<string> relPaths,
            bool required,
            List<KeyValuePair<string, string>> target)
        {
            for (int i = 0; i < relPaths.Count; i++)
            {
                string fullSrc;
                if (DesktopPetPolicy.IsSafeSkinAssetPath(sourceDir, relPaths[i], out fullSrc) && (required || File.Exists(fullSrc)))
                {
                    AddUniquePair(target, relPaths[i].Replace('/', Path.DirectorySeparatorChar), fullSrc);
                }
            }
        }

        private static void AddUniquePair(List<KeyValuePair<string, string>> list, string rel, string fullSrc)
        {
            for (int i = 0; i < list.Count; i++)
            {
                if (string.Equals(list[i].Key, rel, StringComparison.OrdinalIgnoreCase)) return;
            }
            list.Add(new KeyValuePair<string, string>(rel, fullSrc));
        }

        private static void AddUniqueZipPlan(List<KeyValuePair<string, ZipArchiveEntry>> plan, string dstRel, ZipArchiveEntry entry)
        {
            for (int i = 0; i < plan.Count; i++)
            {
                if (string.Equals(plan[i].Key, dstRel, StringComparison.OrdinalIgnoreCase)) return;
            }
            plan.Add(new KeyValuePair<string, ZipArchiveEntry>(dstRel, entry));
        }

        private static void CopyFileSafe(string srcFile, string dstFile)
        {
            string dstParent = Path.GetDirectoryName(dstFile);
            if (!string.IsNullOrEmpty(dstParent)) Directory.CreateDirectory(dstParent);
            if (!string.Equals(Path.GetFullPath(srcFile), Path.GetFullPath(dstFile), StringComparison.OrdinalIgnoreCase))
            {
                File.Copy(srcFile, dstFile, true);
            }
        }

        private static void WriteJsonFile(string path, Dictionary<string, object> obj)
        {
            string text = CreateJson().Serialize(obj);
            File.WriteAllText(path, text, new UTF8Encoding(false));
        }

        private static string ReadZipEntryText(ZipArchiveEntry entry)
        {
            using (Stream s = entry.Open())
            using (StreamReader sr = new StreamReader(s, Encoding.UTF8, true))
            {
                return sr.ReadToEnd();
            }
        }

        private static JavaScriptSerializer CreateJson()
        {
            JavaScriptSerializer json = new JavaScriptSerializer();
            json.MaxJsonLength = 8 * 1024 * 1024;
            return json;
        }

        private static bool IsOpenRigFileName(string fileName)
        {
            if (string.IsNullOrEmpty(fileName)) return false;
            return string.Equals(fileName, "rig.json", StringComparison.OrdinalIgnoreCase)
                || fileName.EndsWith(".openrig.json", StringComparison.OrdinalIgnoreCase);
        }

        private static string FindOpenRigFileInDir(string dir)
        {
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return null;
            string exact = Path.Combine(dir, "rig.json");
            if (File.Exists(exact)) return exact;
            string[] matches = Directory.GetFiles(dir, "*.openrig.json", SearchOption.TopDirectoryOnly);
            return matches.Length > 0 ? matches[0] : null;
        }

        private static string StripModel3Suffix(string fileName)
        {
            if (string.IsNullOrEmpty(fileName)) return "";
            if (fileName.EndsWith(".model3.json", StringComparison.OrdinalIgnoreCase))
            {
                return fileName.Substring(0, fileName.Length - ".model3.json".Length).Trim();
            }
            return (Path.GetFileNameWithoutExtension(fileName) ?? "").Trim();
        }

        private static bool IsAnimatedExt(string pathOrExt)
        {
            if (string.IsNullOrEmpty(pathOrExt)) return false;
            return pathOrExt.EndsWith(".gif", StringComparison.OrdinalIgnoreCase)
                || pathOrExt.EndsWith(".webp", StringComparison.OrdinalIgnoreCase);
        }

        private static string FindShallowestMatch(List<string> paths, Predicate<string> pred)
        {
            string best = null;
            int bestDepth = int.MaxValue;
            for (int i = 0; i < paths.Count; i++)
            {
                if (!pred(paths[i])) continue;
                int depth = CountChar(paths[i], '/');
                if (depth < bestDepth)
                {
                    bestDepth = depth;
                    best = paths[i];
                }
            }
            return best;
        }

        private static string FindShallowestAnimDir(List<string> paths)
        {
            string bestDir = null;
            int bestDepth = int.MaxValue;
            for (int i = 0; i < paths.Count; i++)
            {
                if (!IsAnimatedExt(paths[i])) continue;
                string dir = GetRelDir(paths[i]);
                int depth = dir.Length == 0 ? 0 : (CountChar(dir, '/') + 1);
                if (depth < bestDepth)
                {
                    bestDepth = depth;
                    bestDir = dir;
                }
            }
            return bestDir;
        }

        private static string GetRelDir(string normRel)
        {
            int idx = normRel.LastIndexOf('/');
            return idx > 0 ? normRel.Substring(0, idx) : "";
        }

        private static string GetRelFileName(string normRel)
        {
            int idx = normRel.LastIndexOf('/');
            return idx >= 0 ? normRel.Substring(idx + 1) : normRel;
        }

        private static int CountChar(string s, char ch)
        {
            int c = 0;
            for (int i = 0; i < s.Length; i++) if (s[i] == ch) c++;
            return c;
        }

        private static Encoding GetGbkEncoding()
        {
            try { return Encoding.GetEncoding(936); }
            catch (Exception) { return Encoding.Default; }
        }
    }
}
