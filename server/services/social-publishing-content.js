const { createHash } = require('node:crypto');
const { load } = require('cheerio');
const sharp = require('sharp');
const { parseTweet } = require('twitter-text');
const markdown = require('markdown-it')({ html: false });
const { fail } = require('./social-publishing-platforms');
const publishing = require('./publishing');
const { hydrateImages } = require('./publishing-media');

function clip(value, limit) {
  return Array.from(String(value || '').trim()).slice(0, limit).join('');
}

function boundText(value, max, field, required = true) {
  const text = typeof value === 'string' ? value.trim() : '';
  if ((required && !text) || Array.from(text).length > max) {
    throw fail(400, field + '须在' + max + '字以内' + (required ? '且不能为空。' : '。'));
  }
  return text;
}

async function loadSnapshot(userId, source) {
  if (!source || typeof source.id !== 'string' || typeof source.revision !== 'string') throw fail(400, '请先保存要发布的稿件。');
  if (source.kind === 'arxiv') {
    const service = require('./arxiv-editorial-workspace');
    try { return await service.publishingSnapshot(userId, service.dateValue(source.date), source.id, source.revision); }
    catch (error) { if (error.statusCode) throw error; throw fail(422, '请先修正 arXiv 稿件中的原文引用。'); }
  }
  if (source.kind !== 'personal') throw fail(400, '无法识别稿件来源。');
  const draft = publishing.getDraft(userId, source.id);
  if (draft.status !== 'ready' || draft.updated_at !== source.revision) throw fail(409, '草稿已更新或正在生成，请重新保存后提交。');
  return { ...draft, images: hydrateImages(userId, source.id) };
}

function findImage(draft, id) {
  const image = draft.images.find(item => item.id === id);
  if (!image || !/^data:image\/(?:jpeg|png|webp);base64,/.test(image.data_uri)) {
    throw fail(422, '配图不可用，请重新选择图片。');
  }
  return { mime: image.mime_type, data: image.data_uri.split(',', 2)[1], origin: image.origin };
}

async function wechatImage(image) {
  const input = Buffer.from(image.data, 'base64');
  const output = await sharp(input, { limitInputPixels: 25000000 }).resize({ width: 1440, height: 1440, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' }).jpeg({ quality: 75 }).toBuffer();
  if (output.length > 1024 * 1024) throw fail(422, '公众号配图超过 1 MB，请换用较小的图片。');
  return { mime: 'image/jpeg', data: output.toString('base64') };
}

async function forPlatform(draft, platform, target) {
  if (platform === 'wechat') {
    const { renderWechat } = require('./publishing-render');
    const mode = target.mode ?? 'draft';
    if (!['draft','publish'].includes(mode)) throw fail(400, '请选择公众号草稿或正式发布。');
    const title = boundText(target.title ?? clip(draft.wechat.title, 32), 32, '公众号标题');
    const summary = boundText(target.summary ?? clip(draft.wechat.summary, 120), 120, '公众号摘要', false);
    const author = boundText(target.author, 16, '署名', false);
    const ids = [...new Set(draft.wechat.images?.map(placement => placement.image_id))];
    if (!ids.length) throw fail(422, '请先为公众号正文保存一张配图，首张配图将用作封面。');
    const paths = new Map(ids.map((id, index) => [id, `images/eagleye-publish-${index}.jpg`]));
    const document = load(await renderWechat({ ...draft, wechat: { ...draft.wechat, title, summary } }, paths));
    const article = document('.article');
    article.children('h1').first().remove();
    const html = article.html();
    if (!html || Array.from(html).length >= 20000) throw fail(422, '公众号正文或排版超出平台长度，请缩短稿件。');
    const images = [];
    for (const [id, path] of paths) images.push({ path, ...await wechatImage(findImage(draft, id)) });
    return { title, summary, author, html, images, draftOnly: mode === 'draft' };
  }
  if (platform === 'x') {
    const posts = Array.isArray(draft.x) ? draft.x.map(post => post.ready_text)
      : [target.text ?? clip(draft.wechat.summary || draft.wechat.title, 125)];
    if (!posts.length || posts.length > 16 || posts.some(text => typeof text !== 'string' || !text.trim() || !parseTweet(text.trim()).valid)) {
      throw fail(422, 'X 正文为空或超过平台长度。请在草稿中修改串帖，或在发布面板编辑单帖。');
    }
    const ids = draft.wechat.images || [];
    const imageId = Array.isArray(draft.x) ? (draft.assets?.x && 'x') : ids[0]?.image_id;
    const image = imageId ? findImage(draft, imageId) : null;
    if (target.require_image && !image) throw fail(422, 'X 配图尚未生成，请补图后再提交。');
    if (image && Buffer.byteLength(image.data, 'base64') > 5 * 1024 * 1024) throw fail(422, 'X 配图超过 5 MB，请替换。');
    return { title: clip(posts[0], 120), posts: posts.map(text => text.trim()), image, aiImage: image?.origin === 'generated' };
  }
  if (platform === 'linkedin') {
    const source = draft.sources.find(item => typeof item.url === 'string' && /^https?:\/\//i.test(item.url))?.url;
    const text = boundText(target.linkedin_text ?? [draft.wechat.title, draft.wechat.summary, source].filter(Boolean).join('\n\n'),
      3000, 'LinkedIn 正文');
    const id = draft.wechat.images?.[0]?.image_id || (draft.assets?.x && 'x');
    const image = id ? findImage(draft, id) : null;
    if (target.require_image && !image) throw fail(422, 'LinkedIn 配图尚未生成，请补图后再提交。');
    if (image && Buffer.byteLength(image.data, 'base64') > 5 * 1024 * 1024) throw fail(422, 'LinkedIn 配图超过 5 MB，请替换。');
    return { title: clip(draft.wechat.title || text, 120), posts: [text], image };
  }
  if (platform === 'bilibili') {
    const category = Number(target.bilibili_category);
    if (!Number.isSafeInteger(category) || category <= 0) throw fail(400, '请选择 B 站专栏分类。');
    const title = boundText(target.bilibili_title ?? clip(draft.wechat.title, 40), 40, 'B 站专栏标题');
    const html = markdown.render(draft.wechat.markdown || '');
    const plain = load(html).text().trim().replace(/\s+/g, ' ');
    if (Array.from(plain).length < 200 || Array.from(plain).length > 40000) throw fail(422, 'B 站专栏正文需要 200 至 40000 字。');
    const id = draft.wechat.images?.[0]?.image_id;
    const image = id ? await wechatImage(findImage(draft, id)) : null;
    if (target.require_image && !image) throw fail(422, 'B 站专栏配图尚未生成，请补图后再提交。');
    return { category, title, html, summary: clip(plain, 250), image };
  }
  const title = boundText(draft.xiaohongshu.title, 20, '小红书标题');
  if (!draft.xiaohongshu.cards?.length) throw fail(422, '请先生成小红书图卡。');
  const hash = createHash('sha256').update(JSON.stringify({
    theme: draft.theme, xiaohongshu: draft.xiaohongshu,
    images: draft.images.filter(item => draft.xiaohongshu.cards.some(card => card.image_id === item.id)).map(item => item.data_uri),
    sources: draft.sources.map(({ id, title, url }) => ({ id, title, url })),
  })).digest('hex');
  const { exportDraft, xiaohongshuCaption } = require('./publishing-render');
  const result = await exportDraft(draft, 'xiaohongshu-zip');
  return { title, hash, caption: xiaohongshuCaption(draft.xiaohongshu), bundle: result.body.toString('base64') };
}

module.exports = { loadSnapshot, forPlatform, findImage };
