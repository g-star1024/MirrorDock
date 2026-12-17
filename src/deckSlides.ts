export type DeckSlide = { path: string; name: string };

const DECK_STORAGE_KEY = "mirrordock.deckSlides";
export const DECK_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "pdf"];

export function readDeckSlides(): DeckSlide[] {
  try {
    const value = JSON.parse(localStorage.getItem(DECK_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value
      .filter((item): item is DeckSlide => Boolean(item && typeof item.path === "string" && typeof item.name === "string"))
      .slice(0, 200);
  } catch {
    return [];
  }
}

export function writeDeckSlides(slides: DeckSlide[]): void {
  try { localStorage.setItem(DECK_STORAGE_KEY, JSON.stringify(slides)); } catch { /* Storage failure must not block presenting. */ }
}

export function isDeckSlidePath(path: string): boolean {
  const ext = path.split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase() ?? "";
  return DECK_EXTENSIONS.includes(ext);
}
