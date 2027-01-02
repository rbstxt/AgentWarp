// Chromium keeps every SVG image as a page of its own, and looks at all of these pages after every task of the
// main thread. With the 1500 costumes of a large project each task takes 0.1 to 0.8 ms longer, everywhere in the
// editor. SheetImage takes the place of the <img> of a costume. Many costumes that are loaded together share one
// SVG image, so they can still be drawn at any time and in any size.

const PREFIX = 'data:image/svg+xml;utf8,';

/** Costumes on one sheet. More would make each of them slower to draw. */
const COUNT = 24;

/** Larger costumes get an image of their own. Far away from the origin, positions are less precise. */
const LARGEST = 1024;

/** Empty pixels around each costume, so that the next one never touches it. */
const GAP = 4;

/** How long to wait for more costumes (ms). */
const WAIT = 5;

// Style sheets and scripts would affect the other costumes, and so would fonts.
const ALONE = /<(?:\w+:)?(?:style|script|text|foreignObject|animate\w*|set|a|view|switch)[\s>/]|<\?|<!|\s(?:xml:base|class|on\w+)=/i;

const number = (tag, name) => {
  const match = new RegExp(`\\s${name}="([\\d.]+)(?:px)?"`).exec(tag);
  return match ? Number(match[1]) : NaN;
};

/**
 * @param {string} text an SVG
 * @param {string} prefix for its IDs
 * @returns {string} the SVG with IDs that no other costume has
 */
export const renameIds = (text, prefix) => {
  const ids = new Set();
  for (const match of text.matchAll(/\sid="([^"]*)"/g)) ids.add(match[1]);
  if (ids.size === 0) return text;
  // Only inside of tags. There are no comments or CDATA sections here (see ALONE).
  return text.replace(/<[^>]*>/g, (tag) => tag
    .replace(/(\sid=")([^"]*)/g, `$1${prefix}$2`)
    .replace(/(url\((?:&quot;|["'])?#)/g, `$1${prefix}`)
    .replace(/(\s(?:\w+:)?href="#)/g, `$1${prefix}`));
};

/**
 * @param {string} text an SVG from scratch-svg-renderer
 * @returns {{text: string, width: number, height: number}|null} null if it needs an image of its own
 */
const readCell = (text) => {
  const tag = /^<svg[^>]*>/.exec(text)?.[0];
  if (!tag || ALONE.test(text) || /\s(?:x|y|style|transform|overflow|preserveAspectRatio|aria-\w+)=/.test(tag)) return null;
  const width = number(tag, 'width');
  const height = number(tag, 'height');
  if (!(width > 0 && height > 0 && width <= LARGEST && height <= LARGEST)) return null;
  // Chromium draws others with a tiny stretch, so a few pixels at the edges would change.
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  return {text, width, height};
};

let waiting = [];
let timer = null;

const flush = () => {
  clearTimeout(timer);
  timer = null;
  const images = waiting;
  waiting = [];
  if (images.length === 1) {
    images[0]._loadAlone();
    return;
  }
  // Rows of about the same length as their number.
  const across = Math.ceil(Math.sqrt(images.length));
  let x = 0;
  let y = 0;
  let row = 0;
  let right = 0;
  let text = '';
  images.forEach((image, index) => {
    if (index % across === 0) {
      x = 0;
      y += row;
      row = 0;
    }
    const cell = image._cell;
    image._x = x;
    image._y = y;
    text += renameIds(`<svg x="${x}" y="${y}"${cell.text.slice(4)}`, `s${index}_`);
    x += cell.width + GAP;
    row = Math.max(row, cell.height + GAP);
    right = Math.max(right, x);
  });
  const sheet = new Image();
  const loads = images.map((image) => image._load);
  const current = (run) => images.forEach((image, index) => {
    if (image._load === loads[index]) run(image);
  });
  sheet.onload = () => current((image) => image._finish(sheet));
  // One of them is broken.
  sheet.onerror = () => current((image) => image._loadAlone());
  sheet.src = PREFIX + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${right}" height="${y + row}">${text}</svg>`
  );
};

/** As much of HTMLImageElement as SVGSkin needs. */
export class SheetImage {
  constructor() {
    this.onload = null;
    this._image = null;
    this._load = 0;
    this._cell = null;
    this._x = 0;
    this._y = 0;
    this._src = '';
  }

  set src(value) {
    this._load++;
    this._src = value;
    this._image = null;
    this._cell = value.startsWith(PREFIX) ? readCell(decodeURIComponent(value.slice(PREFIX.length))) : null;
    waiting = waiting.filter((image) => image !== this);
    if (!this._cell) {
      this._loadAlone();
      return;
    }
    waiting.push(this);
    if (waiting.length >= COUNT) flush();
    else timer ??= setTimeout(flush, WAIT);
  }

  get src() {
    return this._src;
  }

  get complete() {
    return this._image !== null;
  }

  get naturalWidth() {
    return this._cell ? this._cell.width : this._image?.naturalWidth ?? 0;
  }

  get naturalHeight() {
    return this._cell ? this._cell.height : this._image?.naturalHeight ?? 0;
  }

  _loadAlone() {
    const load = this._load;
    const image = new Image();
    const done = () => {
      if (this._load === load) this._finish(image);
    };
    this._cell = null;
    this._x = 0;
    this._y = 0;
    image.onload = done;
    image.onerror = () => {
      // Like an <img>: complete, but without an onload.
      if (this._load === load) this._image = image;
    };
    image.src = this._src;
  }

  _finish(image) {
    this._image = image;
    // Not needed anymore, and it can be long.
    if (this._cell) this._cell = {width: this._cell.width, height: this._cell.height};
    this._src = '';
    this.onload?.();
  }

  /**
   * Like context.drawImage(this, 0, 0). The canvas must not be larger than the costume.
   * @param {CanvasRenderingContext2D} context where to draw
   */
  draw(context) {
    context.drawImage(this._image, -this._x, -this._y);
  }
}

/**
 * @param {Function} SVGSkin from scratch-render
 */
export const useSheets = (SVGSkin) => {
  const {prototype} = SVGSkin;
  const {setSVG, _drawImage, drawSmall, dispose} = prototype;
  // These give drawImage() the image of the skin.
  const drawing = (original) => function (context, ...others) {
    const image = this._svgImage;
    if (!(image instanceof SheetImage)) return original.call(this, context, ...others);
    const {drawImage} = CanvasRenderingContext2D.prototype;
    context.drawImage = function (source, ...position) {
      if (source === image) image.draw(context);
      else drawImage.call(context, source, ...position);
    };
    try {
      return original.call(this, context, ...others);
    } finally {
      delete context.drawImage;
    }
  };
  prototype._drawImage = drawing(_drawImage);
  prototype.drawSmall = drawing(drawSmall);
  prototype.setSVG = function (...parameters) {
    if (!(this._svgImage instanceof SheetImage)) this._svgImage = new SheetImage();
    return setSVG.apply(this, parameters);
  };
  prototype.dispose = function () {
    dispose.call(this);
    // Others can still need the sheet.
    if (this._svgImage instanceof SheetImage) this._svgImage = new SheetImage();
  };
};
