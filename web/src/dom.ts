/** The page's element with this id, which its HTML must have. */
export function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`page has no #${id} element`);
  return found as T;
}
