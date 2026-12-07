// clip.html: mounts the page of one clip.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ClipPage } from "./components/ClipPage.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <ClipPage />
  </StrictMode>,
);
