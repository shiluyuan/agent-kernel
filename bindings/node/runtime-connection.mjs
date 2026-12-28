export const connect = Symbol("kernel pool admission");
export function openRuntime(pool, request) {
  if (!pool?.[connect]) throw TypeError("Expected a Kernel runtime pool");
  return pool[connect](request);
}
