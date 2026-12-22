/**
 * Guarded HTML loader for pages we scrape: size, node count and nesting depth are
 * bounded while parsing, so a hostile or broken page cannot make a selector run
 * over an unbounded tree. Exposes only the jQuery-like subset the connectors use.
 */
const { Parser, DomHandler, DomUtils, ElementType } = require('htmlparser2');
const { selectAll, is } = require('css-select');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 200;
const MAX_NODES = 150_000;
// Match the serialization the previous cheerio pipeline produced for WeChat.
const SERIALIZE = { encodeEntities: 'utf8' };
// Same rule as domhandler's isTag: elements, including <script> and <style>.
const isTag = node => node.type === ElementType.Tag || node.type === ElementType.Script || node.type === ElementType.Style;

function limitError(limit) {
  return Object.assign(new Error('html_' + limit + '_limit'), { name: 'HtmlLimitError', code: 'HTML_LIMIT', limit });
}

class GuardedHandler extends DomHandler {
  constructor(limits) {
    super();
    this.limits = limits;
    this.opened = 0;
  }

  onopentag(name, attribs) {
    super.onopentag(name, attribs);
    this.opened += 1;
    if (this.opened > this.limits.maxNodes) throw limitError('node');
    // tagStack always holds the document at its bottom.
    if (this.tagStack.length - 1 > this.limits.maxDepth) throw limitError('depth');
  }
}

class Selection extends Array {
  constructor(nodes, document) {
    super(nodes.length);
    for (let i = 0; i < nodes.length; i++) this[i] = nodes[i];
    this.document = document;
  }

  _make(nodes) { return new Selection(nodes, this.document); }
  toArray() { return Array.from(this); }
  first() { return this._make(this.slice(0, 1)); }
  each(fn) {
    for (let i = 0; i < this.length; i++) fn.call(this[i], i, this[i]);
    return this;
  }
  filter(selector) {
    if (typeof selector === 'function') return this._make(Array.prototype.filter.call(this, (node, i) => selector.call(node, i, node)));
    return this._make(Array.from(this).filter(node => isTag(node) && is(node, selector)));
  }
  find(selector) {
    // css-select skips a document passed inside an array, but accepts it alone.
    const scope = this.length === 1 && this[0] === this.document ? this[0] : this.toArray();
    return this._make(selectAll(selector, scope));
  }
  closest(selector) {
    const found = [];
    for (let node of this) {
      if (!isTag(node)) node = node.parent;
      for (; node && isTag(node); node = node.parent) {
        if (is(node, selector)) {
          if (!found.includes(node)) found.push(node);
          break;
        }
      }
    }
    return this._make(found);
  }
  children(selector) {
    const found = [];
    for (const node of this) {
      for (const child of node.children || []) {
        if (isTag(child) && (!selector || is(child, selector))) found.push(child);
      }
    }
    return this._make(found);
  }
  attr(name) {
    const node = this[0];
    return node && isTag(node) ? DomUtils.getAttributeValue(node, name) : undefined;
  }
  text() { return DomUtils.textContent(this.toArray()); }
  html() {
    const node = this[0];
    return node ? DomUtils.getInnerHTML(node, SERIALIZE) : null;
  }
  remove() {
    for (const node of this) DomUtils.removeElement(node);
    return this;
  }
}

function parse(html, limits) {
  if (Buffer.byteLength(html, 'utf8') > limits.maxBytes) throw limitError('size');
  const handler = new GuardedHandler(limits);
  new Parser(handler).end(html);
  return handler.root;
}

/**
 * load(html, { maxBytes, maxDepth, maxNodes }) → callable root selection with the
 * Selection methods bound to it: load(html)('a[href]'), load(html).text(),
 * $(node), $(selection). Throws an HTML_LIMIT error before any selector runs
 * when the page is too large, too dense or nested too deeply.
 */
function load(html, options = {}) {
  const limits = {
    maxBytes: options.maxBytes ?? MAX_BYTES,
    maxDepth: options.maxDepth ?? MAX_DEPTH,
    maxNodes: options.maxNodes ?? MAX_NODES,
  };
  const document = parse(typeof html === 'string' ? html : String(html ?? ''), limits);
  const root = new Selection([document], document);
  const select = (selector, context) => {
    if (selector instanceof Selection) return selector;
    if (typeof selector === 'string') return new Selection(selectAll(selector, context || document), document);
    if (selector && typeof selector === 'object') return new Selection([selector], document);
    return root;
  };
  for (const name of Object.getOwnPropertyNames(Selection.prototype)) {
    if (name !== 'constructor' && typeof Selection.prototype[name] === 'function') {
      select[name] = (...args) => root[name](...args);
    }
  }
  select.root = () => root;
  return select;
}

module.exports = { load, MAX_BYTES, MAX_DEPTH, MAX_NODES };
