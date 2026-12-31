// ComfyUI's shared VAE directory contains image, video and audio models.
// A listed image VAE can still produce a 4D tensor where H3 requires 5D.
const base = name => String(name || "").split(/[\\/]/).pop().toLowerCase().replace(/\.(safetensors|sft|pt|pth|ckpt|bin)$/,"");
const defaults = {
  video:["minimax_h3_video_vae_fp16","minimax_h3_video_vae_int8_convrot"],
  audio:["minimax_h3_audio_vae_fp32"],
};

export function wrongVaeRole(name, role) {
  const file = base(name);
  if (/^(?:ae$|minimax_h3_image_vae(?:_|$)|qwen[_-]?image.*vae|flux.*vae)/.test(file)) return true;
  const kind = file.match(/^minimax_h3_(video|audio)_vae(?:_|$)/)?.[1];
  return !!kind && kind !== role;
}

export function checkH3VaeRoles({videoVae, audioVae}) {
  if (wrongVaeRole(videoVae, "video")) throw new Error("视频 VAE 类型不匹配，请选用 MiniMax H3 视频 VAE。");
  if (wrongVaeRole(audioVae, "audio")) throw new Error("音频 VAE 类型不匹配，请选用 MiniMax H3 音频 VAE。");
}

export function selectH3Vae(names, preferred, role) {
  const wanted = base(preferred);
  if (wanted && !wrongVaeRole(preferred,role)) {
    if (names.includes(preferred)) return preferred;
    const moved = names.filter(name => base(name) === wanted);
    if (moved.length === 1) return moved[0];
    if (moved.length > 1 || !defaults[role].includes(wanted)) return "";
  }
  for (const key of defaults[role]) {
    const matches = names.filter(name => base(name) === key);
    if (matches.length) return matches.length === 1 ? matches[0] : "";
  }
  const prefix = "minimax_h3_" + role + "_vae";
  const family = names.filter(name => base(name) === prefix || base(name).startsWith(prefix + "_"));
  return family.length === 1 ? family[0] : "";
}
