// The page's one model of what extensions publish (`ui.ts`), apart from what follows it and opens
// its rows (`index.ts`), so a tab of a row reads it (`src/turns/input.ts`).
import { connection } from "../connection/index.ts";
import { ExtensionItems } from "./ui.ts";

export const items = new ExtensionItems(
  (message) => console.warn(`[pult-shell] ${message}`),
  () => connection.environments.map((environment) => environment.environmentId),
);
