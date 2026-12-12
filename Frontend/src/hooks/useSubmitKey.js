import { useRef } from "react";
import { createSubmitKey } from "../lib/idempotencyKey";

/** Idempotency key for one open form (see lib/idempotencyKey.js). */
export default function useSubmitKey() {
  const ref = useRef(null);
  if (!ref.current) ref.current = createSubmitKey();
  return ref.current;
}
