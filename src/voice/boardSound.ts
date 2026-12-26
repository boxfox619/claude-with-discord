/** 아이패드 현황판이 다음 상태 보고(몇 초 간격) 때 가져가 스피커로 트는 소리 하나 */
import type { NightMode } from "./nightMode.js";

const KEEP_MS = 30_000; // 만든 뒤 이 시간 안에 화면이 가져가야 튼다

interface Sound {
  id: number;
  parts: Buffer[];
  volume: number;
  force: boolean;
  /** 점검할 때만: 화면이 이 소리를 트는 동안의 마이크 소리를 올려 보낸다 */
  record: boolean;
}

export class BoardSound {
  private sound: Sound | null = null;

  constructor(private readonly night: Pick<NightMode, "status">) {}

  /** force 가 아니면 야간 모드에는 틀지 않는다 */
  play(parts: Buffer[], { volume = 1, force = false, record = false }: { volume?: number; force?: boolean; record?: boolean } = {}): number {
    this.sound = { id: Date.now(), parts, volume, force, record };
    return this.sound.id;
  }

  current(): Sound | null {
    const { sound } = this;
    if (!sound || Date.now() - sound.id >= KEEP_MS) return null;
    return sound.force || !this.night.status().on ? sound : null;
  }
}
