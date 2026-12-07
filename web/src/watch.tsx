// index.html, served at /?broadcast=: the watch page.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Watch } from "./components/watch/Watch.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Watch />
  </StrictMode>,
);
