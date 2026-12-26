import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const options = { windowsHide: true, timeout: 120000, maxBuffer: 256 * 1024 };
const limit = 512 * 1024 * 1024;
function requireValid(ok) {
  if (!ok) throw Object.assign(Error('artifact_invalid'), { code: 'artifact_invalid' });
}

export function destination(root, sub = '') {
  if (!path.isAbsolute(root) || typeof sub !== 'string' || sub.length > 180 ||
      (sub && sub.split('/').some(s => !/^[\p{L}\p{N}_-]{1,64}$/u.test(s) ||
        /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)))) throw Error('invalid_output');
  fs.mkdirSync(root, { recursive: true });
  let dir = fs.realpathSync(root);
  for (const part of sub ? sub.split('/') : []) {
    dir = path.join(dir, part);
    try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.relative(dir, fs.realpathSync(dir))) throw Error('invalid_output');
  }
  return dir;
}

export async function checkMediaTools() {
  await Promise.all(['ffmpeg','ffprobe'].map(tool => run(tool, ['-version'], options)));
}

async function inspect(file, format) {
  const stat = fs.lstatSync(file);
  requireValid(stat.isFile() && stat.size > 12 && stat.size <= limit);
  const head = Buffer.alloc(12);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, head); } finally { fs.closeSync(fd); }
  const tag = head.toString('latin1');
  const image = tag.startsWith('\x89PNG\r\n\x1a\n') ? ['png','png'] :
    tag.startsWith('\xff\xd8\xff') ? ['mjpeg','jpg'] :
    tag.startsWith('RIFF') && tag.endsWith('WEBP') ? ['webp','webp'] : null;
  requireValid(format === 'original' ? image : format === 'mp3'
    ? tag.startsWith('ID3') || (head.readUInt16BE() & 0xffe0) === 0xffe0
    : format === 'mp4' && tag.slice(4,8) === 'ftyp' && /^(isom|iso\d|mp4[12]|avc1|M4V |dash)/i.test(tag.slice(8)));
  const input = ['-v','error','-protocol_whitelist','file','-f',image ? (image[0] === 'mjpeg' ? 'jpeg' : image[0]) + '_pipe' : format === 'mp4' ? 'mov' : 'mp3','-i',file];
  const probe = await run('ffprobe', [...input,'-count_frames','-show_streams','-show_format','-of','json'], options);
  requireValid(!probe.stderr);
  const { streams, format: container } = JSON.parse(probe.stdout);
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic && +s.nb_read_frames > 0);
  const audio = streams.find(s => s.codec_type === 'audio' && +s.nb_read_frames > 0);
  const meta = { format: image?.[1] ?? format };
  const maps = [];
  if (!image) {
    requireValid(audio && +audio.sample_rate > 0 && audio.channels > 0 && +container.duration > 0);
    if (format === 'mp3') requireValid(container.format_name === 'mp3' && audio.codec_name === 'mp3');
    Object.assign(meta, { audioCodec: audio.codec_name, sampleRate: +audio.sample_rate, channels: audio.channels, duration: +container.duration });
    maps.push('-map','0:' + audio.index);
  }
  if (format !== 'mp3') {
    requireValid(video && video.width > 0 && video.height > 0 && video.width * video.height <= 100000000);
    requireValid(image ? video.codec_name === image[0] : +video.nb_read_frames > 1);
    Object.assign(meta, { width: video.width, height: video.height, codec: video.codec_name });
    if (!image) Object.assign(meta,{ videoFrames:+video.nb_read_frames, presentation:'music-with-cover-art' });
    maps.push('-map','0:' + video.index);
  }
  const decoded = await run('ffmpeg', ['-nostdin','-xerror',...input,...maps,'-f','null','-'], options);
  requireValid(!decoded.stderr);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  const after = fs.lstatSync(file);
  requireValid(after.ino === stat.ino && after.size === stat.size && after.mtimeMs === stat.mtimeMs);
  return { ...meta, bytes: stat.size, sha256: hash.digest('hex') };
}

export async function verifyParent(artifact) {
  const stat = fs.lstatSync(artifact.path);
  requireValid(stat.isFile() && stat.size === artifact.bytes);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(artifact.path)) hash.update(chunk);
  requireValid(hash.digest('hex') === artifact.sha256);
}

// Only called after Electron's completed event. Hard linking is atomic and fails
// if the destination exists, including when another writer wins the race.
export async function publish(file, job) {
  try {
    const meta = await inspect(file, job.format);
    const final = path.join(job.directory, job.jobId + '.' + meta.format);
    fs.linkSync(file, final);
    try { fs.unlinkSync(file); } catch {}
    return { ...meta, path: final };
  } catch {
    throw Object.assign(Error('artifact_invalid'), { code: 'artifact_invalid' });
  }
}
