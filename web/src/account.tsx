// account.html: mounts the account page.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Account } from "./components/Account.tsx";
import { element } from "./dom.ts";

createRoot(element("root")).render(
  <StrictMode>
    <Account />
  </StrictMode>,
);
