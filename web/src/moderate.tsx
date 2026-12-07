// moderate.html: mounts the moderator console.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Moderate } from "./components/Moderate.tsx";
import { element } from "./dom.ts";

createRoot(element("root")).render(
  <StrictMode>
    <Moderate />
  </StrictMode>,
);
