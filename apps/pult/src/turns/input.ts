import { getService, IFileService } from "@codingame/monaco-vscode-api";
import { ThemeIcon } from "@codingame/monaco-vscode-api/vscode/vs/base/common/themables";
import { EditorInputCapabilities } from "@codingame/monaco-vscode-api/vscode/vs/workbench/common/editor";
import { SimpleEditorInput } from "@codingame/monaco-vscode-workbench-service-override/common";

import { items } from "../extensions/items.ts";
import { type PageRow, rowId, type RowName } from "../extensions/ui.ts";
import { toUriPath } from "../files/paths.ts";
import { pultResource } from "../files/workspace.ts";
import { imageReader } from "../reader/images.ts";

export const TURNS_PANE_ID = "pult.shell.turnsPane";

/** A turn's Markdown, or why it could not be read. */
type TurnText = { readonly text: string } | { readonly failed: string };

/** A row's page of turns as its tab is saved: the row, and its title and icon until it is published again. */
export interface SavedTurns extends RowName {
  readonly title: string;
  readonly icon: string | null;
}

/**
 * The tab of an extension row's page of turns (`pane.ts`): the row's title and
 * icon, followed as it is published. Its row stays as last published while its
 * environment is away. A singleton, so one reply box writes the row's draft.
 * `openRow` (`src/extensions/`) opens it, pinned, since a file opened from a
 * preview tab would replace it.
 */
export class TurnsInput extends SimpleEditorInput {
  readonly environmentId: string;
  readonly extension: string;
  readonly key: string;
  private last: PageRow | undefined;
  private icon: string | null;
  /** Each turn's file read, once it could be: a turn is written once. */
  private readonly texts = new Map<string, TurnText>();
  private readonly images = new Map<string, ReturnType<typeof imageReader>>();

  constructor(saved: SavedTurns) {
    super(undefined);
    this.environmentId = saved.environmentId;
    this.extension = saved.extension;
    this.key = saved.key;
    this.icon = saved.icon;
    this.addCapability(EditorInputCapabilities.Singleton);
    this.setName(saved.title);
    this.update();
    this._register({ dispose: items.subscribe(() => this.update()) });
  }

  /** The row as last published; none before it is, nor once its extension published its rows without it. */
  row(): PageRow | undefined {
    // Read now: another listener may ask before this one has heard.
    const now = items.row(this.environmentId, this.extension, this.key);
    if (now !== undefined || items.answeredOn(this.environmentId, this.extension)) this.last = now;
    return this.last;
  }

  /** Whether its extension published its rows without it. */
  get gone(): boolean {
    return this.row() === undefined && items.answeredOn(this.environmentId, this.extension);
  }

  /** The turn's Markdown, read once for the tab's life; one that could not be is read again at the next ask. */
  async text(file: string): Promise<TurnText> {
    const known = this.texts.get(file);
    if (known !== undefined) return known;
    try {
      const { value } = await (await getService(IFileService)).readFile(this.resourceOf(file));
      const read = { text: value.toString() };
      this.texts.set(file, read);
      return read;
    } catch (error) {
      return { failed: error instanceof Error ? error.message : String(error) };
    }
  }

  /** The image `src` names in the turn's file (`imageReader`). */
  image(file: string, src: string) {
    const read = this.images.get(file) ?? imageReader(this.resourceOf(file));
    this.images.set(file, read);
    return read(src);
  }

  private resourceOf(file: string) {
    return pultResource(this.environmentId, toUriPath(file));
  }

  saved(): SavedTurns {
    const { environmentId, extension, key, icon } = this;
    return { environmentId, extension, key, icon, title: this.getName() };
  }

  override getIcon(): ThemeIcon | undefined {
    return this.icon === null ? undefined : ThemeIcon.fromId(this.icon);
  }

  override get typeId(): string {
    return TURNS_PANE_ID;
  }

  override matches(other: unknown): boolean {
    return other instanceof TurnsInput && rowId(other) === rowId(this);
  }

  /** Setting the name fires the label change that redraws the icon. */
  private update(): void {
    const now = this.row();
    if (now === undefined) return;
    const icon = now.row.icon ?? null;
    if (now.row.title === this.getName() && icon === this.icon) return;
    this.icon = icon;
    this.setName(now.row.title);
  }
}
