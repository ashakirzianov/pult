// GT, which upstream's strings read, the client runtime's connection messages among them: upstream's
// app starts it as the first import of its `main.tsx`, and the page as the first of its own
// (`src/main.ts`), since the connection starts at boot, before any pane loads the view.
import "~/i18n/initializeI18n";
