// Secrets shown on a page stay out of the site's analytics. Production pages load Rybbit
// (deploy/tv/README.md#analytics): its session replay leaves out an element with the rr-block class, and
// its copy tracking reads the selection when a copy event reaches the document, so a copy from
// inside the element stops before it gets there. The copy itself still happens.

import type { ClipboardEvent } from "react";

/** Props for an element that shows a secret, with its own class names. */
export function secret(className = "") {
  return {
    className: `${className} rr-block`.trim(),
    onCopy: (event: ClipboardEvent) => event.stopPropagation(),
  };
}
