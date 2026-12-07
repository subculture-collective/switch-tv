// clip.html: mounts the page of one clip.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClipPage } from "./components/ClipPage.tsx";
import { element } from "./dom.ts";

createRoot(element("root")).render(
  <StrictMode>
    <ClipPage />
  </StrictMode>,
);
