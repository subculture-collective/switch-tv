// stage.html: mounts the Stage page.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Stage } from "./components/Stage.tsx";
import { element } from "./dom.ts";

createRoot(element("root")).render(
  <StrictMode>
    <Stage />
  </StrictMode>,
);
