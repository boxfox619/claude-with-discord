/** 음성 비서가 맡긴 작업(워커)에 쓸 모델 값을 확인한다. */
import { MODEL_OPTIONS } from "../discord/components/modelSelect.js";

/** CLI 가 최신 버전으로 풀어 주는 별칭 (opus, sonnet, haiku …) */
export const WORKER_MODEL_ALIASES: string[] = MODEL_OPTIONS.map((option) => option.modelId);

const FULL_MODEL_ID = /^claude-[a-z0-9]+(-[a-z0-9]+)*$/;

export type WorkerModelChoice = { ok: true; model?: string } | { ok: false; error: string };

/**
 * 비었거나 "default" 면 model 없이 돌려준다(기본 모델).
 * 전체 ID 는 CLI 가 아는 목록에 있을 때만 받는다. 목록을 못 읽으면(null) 모양만 확인한다.
 */
export async function chooseWorkerModel(
  input: string | undefined,
  listModelIds: () => Promise<string[] | null>,
): Promise<WorkerModelChoice> {
  const model = input?.trim().toLowerCase() ?? "";
  if (!model || model === "default") return { ok: true };
  if (WORKER_MODEL_ALIASES.includes(model)) return { ok: true, model };

  const isFullId = FULL_MODEL_ID.test(model);
  const known = isFullId ? await listModelIds() : null;
  if (isFullId && (!known || known.includes(model))) return { ok: true, model };

  const ids = known ? ` 쓸 수 있는 전체 ID: ${known.join(", ")}.` : "";
  return {
    ok: false,
    error: `모델 「${input}」 은 쓸 수 없어 작업을 맡기지 않았습니다. ${WORKER_MODEL_ALIASES.join(", ")} 중 하나나 전체 모델 ID(claude-…)를 넣거나, 비워 두면 기본 모델로 돌립니다.${ids}`,
  };
}
