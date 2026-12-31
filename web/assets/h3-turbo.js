// Only exact, known H3 filenames are defaults. Other model families also use
// "Turbo" in their LoRA names, so a substring match is unsafe here.
export const filePart = value => value.split(/[\\/]/).pop().toLowerCase().replace(/\.safetensors$/,"");
export const isTurboAlias = name => /^(?:(?:默认的?|default|(?:minimax\s*)?h3)\s*)?turbo(?:\s*lora)?$/i.test(name);

export function defaultTurbo(list, defaults, reference) {
  // Keep the original FL default where it is installed. Otherwise use the
  // newer FL2V distillation, never the similarly named Ref2V file.
  const names = reference ? [defaults.ref2vaLora] : [defaults.lora, defaults.fl2vaLora];
  for (const name of names) {
    const matches = list.filter(item => filePart(item) === name);
    if (matches.length === 1) return {name:matches[0]};
    if (matches.length > 1) return {error:"有同名 Turbo LoRA，请指定含子目录的完整文件名。"};
  }
  return {error:"没有找到与 " + (reference ? "Ref2VA" : "FL2VA") + " 匹配的默认 Turbo LoRA，请检查模型目录或指定文件名。"};
}

export function resolveTurbo(list, defaults, mode, unet) {
  const model = filePart(unet || "");
  const reference = model === filePart(defaults.ref2vaUnet);
  if ((!reference && model !== filePart(defaults.unet)) ||
      (mode !== "director" && reference !== (mode === "ref2va"))) {
    throw new Error("无法为当前主模型和模式确定 Turbo LoRA，请核对主模型或指定完整文件名。");
  }
  const result = defaultTurbo(list,defaults,reference);
  if (result.error) throw new Error(result.error);
  return result.name;
}
