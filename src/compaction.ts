/**
 * Compaction lifecycle tracking for the silent-probe preconditions and the
 * `/context` refusal: a probe must not start while an observed compaction can
 * still reject prompts, and no view opens on a projection about to be replaced.
 */
/** Tracks the observable compaction lifecycle that makes a silent probe unsafe. */
export class CompactionState {
	private currentSignal: AbortSignal | undefined;

	/** Whether a compaction observed through `session_before_compact` is still active. */
	public get isActive(): boolean {
		return this.currentSignal !== undefined && !this.currentSignal.aborted;
	}

	/** Track the current compaction until Pi reports its end or its signal aborts. */
	public begin(signal: AbortSignal): void {
		if (signal.aborted) {
			this.currentSignal = undefined;
			return;
		}
		this.currentSignal = signal;
		signal.addEventListener("abort", () => {
			if (this.currentSignal === signal)
				this.currentSignal = undefined;
		}, { once: true });
	}

	/** Clear the current lifecycle after compaction can no longer reject prompts. */
	public finish(): void {
		this.currentSignal = undefined;
	}
}
