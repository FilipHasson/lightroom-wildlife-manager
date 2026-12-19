// Upright pictures, shared by the Catalog and iNaturalist pages.
//
// A raw file's preview is stored the way the sensor saw it: a portrait shot
// comes out lying on its side. Lightroom's orientation (photo.rotate) says how
// to turn it; the picture is turned once on a canvas, so every view (tiles,
// viewer, zoom, the boxes drawn on it) works with an upright image.

const uprightCache = new Map();

/** An object URL of the image at `url` turned `deg` degrees clockwise. */
export function uprightUrl(url, deg) {
  const key = `${url}#${deg}`;
  let made = uprightCache.get(key);
  if (!made) {
    made = (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`No preview (${res.status})`);
      const blob = await res.blob();
      // Lightroom's own previews say the turn they need themselves.
      const turn = res.headers.get("x-turn");
      if (turn != null) deg = Number(turn);
      if (!deg) return URL.createObjectURL(blob);
      const bitmap = await createImageBitmap(blob, { imageOrientation: "none" });
      const turned = deg === 90 || deg === 270;
      const canvas = new OffscreenCanvas(turned ? bitmap.height : bitmap.width, turned ? bitmap.width : bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((deg * Math.PI) / 180);
      ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
      bitmap.close();
      return URL.createObjectURL(await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 }));
    })();
    made.catch(() => uprightCache.delete(key));
    uprightCache.set(key, made);
    // Kept to a few hundred; an image already on screen stays drawn when its URL goes.
    if (uprightCache.size > 300) {
      const [oldKey, old] = uprightCache.entries().next().value;
      uprightCache.delete(oldKey);
      old.then((u) => URL.revokeObjectURL(u)).catch(() => {});
    }
  }
  return made;
}
