// index.html, served at /?broadcast=: the watch page.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Watch } from "./components/watch/Watch.tsx";
import { element } from "./dom.ts";

createRoot(element("root")).render(
  <StrictMode>
    <Watch />
  </StrictMode>,
);
