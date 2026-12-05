// The chat page: the chat panel on its own. With no video, messages show as they arrive.
import { joinChat } from "../chat/panel.ts";
import { chatConfig, guestName } from "./config.ts";
import { element } from "./dom.ts";

joinChat(chatConfig(import.meta.env, location.search, guestName()), {
  status: element("status"),
  log: element("log"),
  form: element("send"),
  input: element("text"),
});
