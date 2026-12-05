// Where the Stage mix draws each participant: a grid of 16:9 tiles, as large as
// fits, rows centred. No DOM, so it runs under `node --test`.

export interface Tile {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Tiles for `count` participants on a `width` x `height` picture, in reading order. */
export function layout(count: number, width = 1280, height = 720): Tile[] {
  if (count <= 0) return [];
  const columns = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const tileWidth = Math.min(width / columns, ((height / rows) * 16) / 9);
  const tileHeight = (tileWidth * 9) / 16;
  const top = (height - rows * tileHeight) / 2;
  const tiles: Tile[] = [];
  for (let i = 0; i < count; i++) {
    const row = Math.floor(i / columns);
    const inRow = Math.min(columns, count - row * columns);
    const left = (width - inRow * tileWidth) / 2;
    tiles.push({
      x: Math.round(left + (i % columns) * tileWidth),
      y: Math.round(top + row * tileHeight),
      width: Math.round(tileWidth),
      height: Math.round(tileHeight),
    });
  }
  return tiles;
}

/** Where a picture of `sourceWidth` x `sourceHeight` goes in `tile`, whole and centred. */
export function fit(sourceWidth: number, sourceHeight: number, tile: Tile): Tile {
  const scale = Math.min(tile.width / sourceWidth, tile.height / sourceHeight);
  const width = Math.round(sourceWidth * scale);
  const height = Math.round(sourceHeight * scale);
  return {
    x: tile.x + Math.round((tile.width - width) / 2),
    y: tile.y + Math.round((tile.height - height) / 2),
    width,
    height,
  };
}
