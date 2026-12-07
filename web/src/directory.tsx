// directory.html: mounts the live channels list.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Directory } from "./components/Directory.tsx";
import { element } from "./dom.ts";

createRoot(element("root")).render(
  <StrictMode>
    <Directory />
  </StrictMode>,
);
