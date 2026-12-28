/** One pane's draft for one server-qualified reference. Never rebase unsaved edits on a refresh. */
export class Draft {
  value: string
  saving = false
  error = ''
  rev: number
  private timer?: ReturnType<typeof setTimeout>
  private saved: string
  private write: (body: string, rev: number) => Promise<number>
  private redraw: () => void

  constructor(
    saved: string,
    rev: number,
    write: (body: string, rev: number) => Promise<number>,
    redraw: () => void,
  ) {
    this.saved = this.value = saved
    this.rev = rev
    this.write = write
    this.redraw = redraw
  }

  get dirty() { return this.value !== this.saved }

  refresh(body: string, rev: number) {
    if (this.saving || this.dirty || rev <= this.rev) return
    this.value = this.saved = body
    this.rev = rev
    this.redraw()
  }

  change(value: string) {
    this.value = value
    clearTimeout(this.timer)
    if (!this.dirty && !this.saving) this.error = ''
    if (this.dirty && !this.error && !this.saving) this.timer = setTimeout(() => void this.save(), 500)
    this.redraw()
  }

  async save() {
    clearTimeout(this.timer)
    if (this.saving || !this.dirty) return
    this.saving = true
    this.error = ''
    this.redraw()
    try {
      // Edits (including undo) made during a PUT follow it with its returned revision.
      while (this.dirty) {
        const body = this.value
        this.rev = await this.write(body, this.rev)
        this.saved = body
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
    } finally {
      clearTimeout(this.timer)
      this.saving = false
      this.redraw()
    }
  }
}
