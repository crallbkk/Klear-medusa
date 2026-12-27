// The sound and red flash of a refused scan or step (spec 6.4.2), and the
// short sound of an accepted one. The person at the bench is looking at the
// lens, not the screen.

let audio: AudioContext | null = null;

function tone(frequency: number, start: number, length: number, type: OscillatorType): void {
  if (!audio) return;
  const from = audio.currentTime + start;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = type;
  osc.frequency.value = frequency;
  gain.gain.setValueAtTime(0.25, from);
  gain.gain.exponentialRampToValueAtTime(0.001, from + length);
  osc.connect(gain).connect(audio.destination);
  osc.start(from);
  osc.stop(from + length);
}

function play(notes: Array<[number, number, number, OscillatorType]>): void {
  try {
    audio ??= new AudioContext();
    // A browser starts sound only after the page has been touched once.
    void audio.resume();
    for (const n of notes) tone(...n);
  } catch {
    // No sound on this machine: the flash and the words remain.
  }
}

export function signalAccepted(): void {
  play([[1320, 0, 0.12, "sine"]]);
}

export function signalRefused(): void {
  play([
    [220, 0, 0.25, "square"],
    [165, 0.28, 0.4, "square"],
  ]);
  const flash = document.createElement("div");
  flash.setAttribute("aria-hidden", "true");
  flash.style.cssText =
    "position:fixed;inset:0;z-index:9999;pointer-events:none;background:rgba(220,38,38,.35);border:16px solid rgb(220,38,38);transition:opacity .5s";
  document.body.appendChild(flash);
  window.setTimeout(() => (flash.style.opacity = "0"), 250);
  window.setTimeout(() => flash.remove(), 800);
}
