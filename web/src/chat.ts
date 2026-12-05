// The chat page: the chat panel on its own. With no video, messages show as they arrive.
import { joinChat } from "../chat/panel.ts";
import { chatConfig } from "./config.ts";
import { element } from "./dom.ts";

await joinChat(chatConfig(import.meta.env, location.search), {
  status: element("status"),
  log: element("log"),
  dropped: element("dropped"),
  form: element("send"),
  input: element("text"),
});
