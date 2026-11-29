/* global chrome */
(() => {
  if (globalThis.eagleyeEditorInstalled) return;
  globalThis.eagleyeEditorInstalled = true;

  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const visible = element => element?.getClientRects().length && getComputedStyle(element).visibility !== 'hidden';
  const first = (root, selector) => Array.from(root.querySelectorAll(selector)).find(visible);
  const linkedInRoot = () => document.querySelector('#interop-outlet')?.shadowRoot || document;
  const wechatRoot = () => document.querySelector('#ueditor_0')?.contentDocument || document;

  async function until(read, message, timeout = 10000) {
    const deadline = Date.now() + timeout;
    do {
      const value = read();
      if (value) return value;
      await delay(180);
    } while (Date.now() < deadline);
    throw new Error(message);
  }

  function control(root, pattern, selector = 'button, a, [role="button"]') {
    return Array.from(root.querySelectorAll(selector)).find(element => visible(element) &&
      [element.getAttribute('aria-label'), element.getAttribute('title'), element.innerText]
        .some(value => value && pattern.test(value.trim())));
  }

  function present(editor) {
    return String(editor.value ?? editor.innerText ?? '').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
  }

  function empty(editor) {
    if (present(editor) || editor.querySelector('img, video')) {
      throw new Error('编辑器已有内容。请打开一份空白稿，或保留现有内容手动编辑。');
    }
  }

  function moveToEnd(editor) {
    editor.focus();
    const selection = editor.ownerDocument.getSelection();
    const range = editor.ownerDocument.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function paste(editor, transfer) {
    editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true }));
  }

  async function text(editor, value) {
    if (!value) return;
    empty(editor);
    editor.focus();
    if (editor.matches('input,textarea')) {
      const type = editor.matches('input') ? HTMLInputElement : HTMLTextAreaElement;
      Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(editor, value);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      moveToEnd(editor);
      const data = new DataTransfer();
      data.setData('text/plain', value);
      paste(editor, data);
      await delay(180);
      if (!present(editor)) editor.ownerDocument.execCommand('insertText', false, value);
    }
    const check = value.trim().replace(/\s/g, '');
    if (present(editor).replace(/\s/g, '') !== check) throw new Error('平台没接收完整的文字。请在刚打开的编辑器里检查。');
  }

  function media(images) {
    const data = new DataTransfer();
    for (const image of images) {
      const bytes = Uint8Array.from(atob(image.data), char => char.charCodeAt(0));
      data.items.add(new File([bytes], image.name, { type: image.mime }));
    }
    return data;
  }

  function attach(input, images) {
    input.files = media(images).files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // The attachment controls and editable fields follow the public web editors.
  // Submit controls are intentionally outside all selectors in this file.
  async function fillX(draft) {
    const boxes = () => Array.from(document.querySelectorAll('[data-testid^="tweetTextarea_"][contenteditable="true"]')).filter(visible);
    const box = await until(() => boxes()[0],
      '请先登录 X，打开空白写帖窗口后返回 Eagleye 重试。');
    const root = box.closest('[role="dialog"]') || document;
    const images = () => root.querySelectorAll('[data-testid="attachments"] img, [data-testid="attachments"] [data-testid="removeMedia"]').length;
    const before = images();
    if (before) throw new Error('X 写帖窗口已有附件，请先打开一份空白帖。');
    await text(box, draft.posts[0]);
    const input = await until(() => root.querySelector('input[data-testid="fileInput"]'), 'X 的图片上传控件尚未就绪。', 6000);
    attach(input, draft.images);
    await until(() => images() > before, 'X 尚未显示图片预览。可在刚打开的页面手动检查或重传。', 9500);
    for (const [index, post] of draft.posts.entries()) {
      if (!index) continue;
      const add = await until(() => first(root, '[data-testid="addButton"]'), 'X 的追加串帖控件未出现，前面已填好的内容可以继续编辑。', 5000);
      add.click();
      const nextBox = await until(() => boxes()[index], 'X 未打开下一条串帖，已填好的内容可以继续编辑。', 5000);
      await text(nextBox, post);
    }
  }

  async function fillLinkedIn(draft) {
    const findEditor = () => first(linkedInRoot(), '.ql-editor[contenteditable="true"], [role="dialog"] [contenteditable="true"]') ||
      first(document, '[role="dialog"] .ql-editor[contenteditable="true"]');
    const open = await until(() => findEditor() || first(document,
      'div[componentkey="draft-text-replaceable-component"], div.share-box-feed-entry__top-bar > button') ||
      control(document, /^(?:start a post|发起动态|开始发帖)$/i),
    '请先登录 LinkedIn，返回 Eagleye 后重试。');
    if (open !== findEditor()) open.click();
    const editor = await until(findEditor, 'LinkedIn 没有打开帖子编辑器。');
    const dialog = editor.closest('[role="dialog"]') || linkedInRoot();
    if (dialog.querySelector('.share-media-edit-image, .share-media-preview, [data-test-image-preview]')) {
      throw new Error('LinkedIn 编辑器已有附件，请先打开一份空白帖。');
    }
    await text(editor, draft.posts[0]);
    const images = () => dialog.querySelectorAll('img[src^="blob:"], img[src^="data:image/"], img[src*="media.licdn.com"], .share-media-edit-image, .share-media-preview, [data-test-image-preview]').length;
    const before = images();
    editor.focus();
    paste(editor, media(draft.images));
    await until(() => images() > before, 'LinkedIn 尚未显示图片预览。正文已填，可以在当前页检查或手动加图。', 12000);
  }

  async function fillXiaohongshu(draft) {
    const upload = () => document.querySelector('input.upload-input[type="file"][accept*="image"], input[type="file"][accept*="image"]');
    const initial = await until(() => upload() || control(document, /^上传图文$/),
      '请先登录小红书创作服务平台，再返回 Eagleye 重试。');
    if (!initial.matches('input')) initial.click();
    const photos = () => document.querySelectorAll('.img-preview-area .pr').length;
    if (photos()) throw new Error('小红书编辑器已有图片。请先打开一份空白图文。');
    for (const [index, image] of draft.images.entries()) {
      const input = await until(() => upload() || document.querySelector('input.upload-input[type="file"]:not([accept])'), '小红书的图卡上传控件未出现。');
      attach(input, [image]);
      await until(() => photos() > index, '小红书尚未显示第 ' + (index + 1) + ' 张图卡，请在发布页检查。', 14000);
    }
    const title = await until(() => first(document, 'div.d-input input, input[placeholder*="标题"]'), '小红书的标题框未出现。');
    const editor = await until(() => first(document, '.tiptap.ProseMirror[contenteditable="true"], .ProseMirror[contenteditable="true"], #post-textarea[contenteditable="true"]'),
      '小红书的正文框未出现。');
    await text(title, draft.title);
    await text(editor, draft.text);
  }

  function wechatFields() {
    const root = wechatRoot();
    const title = first(document, '#js_title .ProseMirror[contenteditable="true"], #title[contenteditable="true"], [data-placeholder*="输入标题"][contenteditable="true"], #title:not([type="hidden"])') ||
      Array.from(document.querySelectorAll('.ProseMirror[contenteditable="true"]')).find(item => visible(item) && item.querySelector('[data-placeholder*="输入标题"]'));
    const body = Array.from(root.querySelectorAll('.ProseMirror[contenteditable="true"], .edui-body-container[contenteditable="true"], body[contenteditable="true"]'))
      .filter(item => visible(item) && item !== title && !item.closest('#js_title'))[0];
    return title && body ? { title, body } : null;
  }

  function articleBlocks(html) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const allowed = new Set(['A','B','BLOCKQUOTE','BR','CAPTION','CODE','DIV','EM','FIGCAPTION','FIGURE','H1','H2','H3','H4','H5','H6','HR','I','IMG','LI','OL','P','PRE','S','SECTION','SPAN','STRONG','TABLE','TBODY','TD','TH','THEAD','TR','U','UL']);
    for (const element of template.content.querySelectorAll('*')) {
      if (!allowed.has(element.tagName)) { element.remove(); continue; }
      for (const attr of Array.from(element.attributes)) {
        if (attr.name === 'href' && element.tagName === 'A' && /^https?:\/\//i.test(attr.value)) continue;
        if (attr.name === 'src' && element.tagName === 'IMG' && /^EAGLEYE_IMAGE_\d+$/.test(attr.value)) continue;
        element.removeAttribute(attr.name);
      }
    }
    return Array.from(template.content.children);
  }

  async function rich(editor, blocks) {
    if (!blocks.length) return;
    const html = blocks.map(block => block.outerHTML).join('');
    const plain = blocks.map(block => block.textContent).join('\n');
    moveToEnd(editor);
    const transfer = new DataTransfer();
    transfer.setData('text/html', html);
    transfer.setData('text/plain', plain);
    const before = editor.innerHTML;
    paste(editor, transfer);
    await delay(200);
    if (editor.innerHTML === before) editor.ownerDocument.execCommand('insertHTML', false, html);
    if (editor.innerHTML === before) throw new Error('公众号未接收这一段正文，可在编辑器里继续编辑。');
  }

  async function fillWechat(draft) {
    const { title, body } = await until(wechatFields, '请在公众号后台打开空白的「新建图文」编辑器，再返回 Eagleye 重试。');
    const blocks = articleBlocks(draft.html);
    const imageByName = new Map(draft.images.map(image => [image.name.replace(/\.[^.]+$/, ''), image]));
    const marked = blocks.flatMap(block => Array.from(block.matches('img') ? [block] : block.querySelectorAll('img')));
    if (!blocks.length || [...imageByName.keys()].some(name => !marked.some(img => img.getAttribute('src') === name))) {
      throw new Error('公众号正文中的配图位置无法识别，请在 Eagleye 重新保存并试一次。');
    }
    empty(body);
    await text(title, draft.title);
    let pending = [];
    for (const block of blocks) {
      const images = block.matches('img') ? [block] : Array.from(block.querySelectorAll('img'));
      if (!images.length) { pending.push(block); continue; }
      await rich(body, pending);
      pending = [];
      for (const marker of images) {
        const source = imageByName.get(marker.getAttribute('src'));
        if (!source) continue;
        moveToEnd(body);
        const count = body.querySelectorAll('img').length;
        paste(body, media([source]));
        await until(() => body.querySelectorAll('img').length > count,
          '公众号未显示刚上传的正文图片。已填的内容在编辑器里，请检查后继续。', 13000);
        marker.remove();
      }
      if (block.textContent.trim()) pending.push(block);
    }
    await rich(body, pending);
    const summary = first(document, '#digest, textarea[placeholder*="摘要"]');
    if (summary && !present(summary)) await text(summary, draft.summary);
  }

  const fill = {
    x: ['https://x.com', fillX],
    linkedin: ['https://www.linkedin.com', fillLinkedIn],
    xiaohongshu: ['https://creator.xiaohongshu.com', fillXiaohongshu],
    wechat: ['https://mp.weixin.qq.com', fillWechat],
  };

  function status(message) {
    const label = document.createElement('div');
    label.setAttribute('role', 'status');
    label.style.cssText = 'position:fixed;top:14px;right:14px;max-width:360px;z-index:2147483647;padding:10px 14px;' +
      'pointer-events:none;border-radius:8px;background:#202522;color:white;font:14px/1.5 system-ui;box-shadow:0 3px 14px #0004';
    label.textContent = 'Eagleye · ' + message;
    document.body.append(label);
    setTimeout(() => label.remove(), 8200);
  }

  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return false;
    if (message?.action === 'open-wechat' && location.origin === fill.wechat[0]) {
      const open = () => control(document, /^(?:写新图文|新建图文|图文消息)$/);
      until(open, '公众号的新建图文入口未出现。', 6500).then(link => {
        reply({ opening: true });
        setTimeout(() => link.click(), 80);
      }, () => reply({ opening: false }));
      return true;
    }
    if (message?.action !== 'fill' || !Object.hasOwn(fill, message.draft?.platform)) return false;
    const [origin, handler] = fill[message.draft.platform];
    if (location.origin !== origin) return false;
    handler(message.draft).then(() => {
      status('图文已填好，请核对后在平台确认发布。');
      reply({ filled: true });
    }, error => {
      status(error.message);
      reply({ error: error.message });
    });
    return true;
  });
})();
