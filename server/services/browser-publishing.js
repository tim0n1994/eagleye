const path = require('node:path');
const fs = require('node:fs/promises');
const JSZip = require('jszip');
const { fail } = require('./social-publishing-platforms');
const { loadSnapshot, forPlatform, findImage } = require('./social-publishing-content');
const { renderCard, renderWechat, xiaohongshuCaption } = require('./publishing-render');

const EXTENSION_FILES = ['manifest.json', 'bridge.js', 'worker.js', 'editors.js'];
const EXTENSION_DIR = path.join(__dirname, '../../extensions/browser-publishing');

async function extensionZip() {
  const zip = new JSZip();
  for (const name of EXTENSION_FILES) zip.file('Eagleye Browser Publishing/' + name, await fs.readFile(path.join(EXTENSION_DIR, name)));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function photo(name, image) {
  if (!image) throw fail(422, '先为稿件选一张配图并保存，再打开发布页。');
  const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[image.mime];
  if (!ext) throw fail(422, '请选用 PNG、JPEG 或 WebP 图片。');
  return { name: name + '.' + ext, mime: image.mime, data: image.data };
}

async function materials(owner, body) {
  const platform = body?.platform;
  if (!['x','linkedin','xiaohongshu','wechat'].includes(platform)) throw fail(400, '请选择浏览器填稿渠道。');
  const draft = await loadSnapshot(owner, body.source);
  if (platform === 'x' || platform === 'linkedin') {
    const target = platform === 'x' ? { text: body.text } : { linkedin_text: body.text };
    const result = await forPlatform(draft, platform, { ...target, require_image: true });
    return { platform, posts: result.posts, images: [photo('eagleye-cover', result.image)] };
  }
  if (platform === 'xiaohongshu') {
    const note = draft.xiaohongshu;
    if (!note.cards?.length || note.cards.length > 6) throw fail(422, '请先保存一至六张图卡。');
    const images = [];
    for (let i = 0; i < note.cards.length; i++) {
      const name = String(i + 1).padStart(2, '0');
      images.push(photo(name, { mime: 'image/png', data: (await renderCard(draft, i)).toString('base64') }));
    }
    return { platform, title: note.title, text: xiaohongshuCaption(note), images };
  }
  const { load } = require('cheerio');
  const placements = draft.wechat.images || [];
  const ids = [...new Set(placements.map(item => item.image_id))];
  if (!ids.length) throw fail(422, '请为公众号正文选图并保存。');
  const paths = new Map(ids.map((id, i) => [id, 'EAGLEYE_IMAGE_' + (i + 1)]));
  const html = load(await renderWechat(draft, paths));
  html('.article').children('h1').first().remove();
  const article = html('.article').html();
  if (!article) throw fail(422, '公众号正文为空，请先保存稿件。');
  return { platform, title: draft.wechat.title, summary: draft.wechat.summary, html: article,
    images: ids.map(id => photo(paths.get(id), findImage(draft, id))) };
}

module.exports = { extensionZip, materials };
