// account.html: mounts the account page.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Account } from "./components/Account.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("page has no #root element");

createRoot(root).render(
  <StrictMode>
    <Account />
  </StrictMode>,
);
