type Write = (body: string, rev: number) => Promise<number>

// Window memory only. A closed pane leaves no callbacks behind, just unresolved edits.
const drafts = new Map<string, Draft>()

export class Draft {
  value: string
  saving = false
  error = ''
  rev: number
  private timer?: ReturnType<typeof setTimeout>
  private saved: string
  readonly key: string
  private listeners = new Set<() => void>()

  private constructor(key: string, saved: string, rev: number) {
    this.key = key
    this.saved = this.value = saved
    this.rev = rev
  }

  static open(key: string, body: string, rev: number, redraw: () => void) {
    const draft = drafts.get(key) ?? new Draft(key, body, rev)
    drafts.set(key, draft)
    draft.listeners.add(redraw)
    return draft
  }

  close(redraw: () => void, write: Write) {
    this.listeners.delete(redraw)
    if (this.listeners.size) return
    if (this.dirty && !this.error) void this.save(write)
    this.releaseIfClean()
  }

  private releaseIfClean() {
    if (!this.listeners.size && !this.saving && !this.dirty) drafts.delete(this.key)
  }

  private redraw() {
    for (const listener of this.listeners) listener()
  }

  discard() {
    if (this.saving) return
    clearTimeout(this.timer)
    this.value = this.saved
    this.error = ''
    this.redraw()
  }

  get dirty() { return this.value !== this.saved }

  refresh(body: string, rev: number) {
    if (this.saving || this.dirty || rev <= this.rev) return
    this.value = this.saved = body
    this.rev = rev
    this.redraw()
  }

  change(value: string, write: Write) {
    this.value = value
    clearTimeout(this.timer)
    if (!this.dirty && !this.saving) this.error = ''
    if (this.dirty && !this.error && !this.saving) this.timer = setTimeout(() => void this.save(write), 500)
    this.redraw()
  }

  async save(write: Write) {
    clearTimeout(this.timer)
    if (this.saving || !this.dirty) return
    this.saving = true
    this.error = ''
    this.redraw()
    try {
      // Edits (including undo) made during a PUT follow it with its returned revision.
      while (this.dirty) {
        const body = this.value
        this.rev = await write(body, this.rev)
        this.saved = body
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
    } finally {
      clearTimeout(this.timer)
      this.saving = false
      this.releaseIfClean()
      this.redraw()
    }
  }
}
