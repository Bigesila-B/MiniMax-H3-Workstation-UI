import { uploadForm, uniqueDisplayFiles } from "./task-tools.js?v=20261229-4";

// 长视频导演台的参考图必须落在 ComfyUI input 目录下的这个子文件夹里：
// timeline_data 的 images[].file 记的就是这个相对路径，服务端照写。
const DIRECTOR_IMAGE_FOLDER = "minimax_h3_timeline_director";

export function createReferenceMedia({ state, elements, hybrid, renderDirectorSegments, toast, fetchJson, apiUrl }) {
  async function uploadMedia(file, comfyUrl, subfolder = "") {
    const body = uploadForm(file, "h3", subfolder);
    const result = await fetchJson(apiUrl("/api/upload", comfyUrl), { method: "POST", body }, 300000);
    const name = result.name || result.filename;
    if (!name) throw new Error("ComfyUI 未返回上传素材的文件名。");
    return [result.subfolder || subfolder, name].filter(Boolean).join("/");
  }

  function loadMediaDuration(file) {
    return new Promise((resolve) => {
      const isVideo = file.type.startsWith("video/");
      const node = document.createElement(isVideo ? "video" : "audio");
      const objectUrl = URL.createObjectURL(file);
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        URL.revokeObjectURL(objectUrl);
        resolve(value);
      };
      node.preload = "metadata";
      node.onloadedmetadata = () => finish(Number.isFinite(node.duration) ? Math.round(node.duration * 1000) / 1000 : 0);
      node.onerror = () => finish(0);
      // 兜底：部分编码浏览器读不出 metadata，别让上传流程卡在这里。
      setTimeout(() => finish(0), 2500);
      node.src = objectUrl;
    });
  }

  // 长视频导演台的参考素材要落进 input 下的子目录（timeline_data 里记的就是这个相对路径），
  // 并按类型回传时间线需要的附加字段：图片给宽高，视频 / 音频给时长。
  async function uploadDirectorAsset(file, comfyUrl) {
    const payload = { file: await uploadMedia(file, comfyUrl, DIRECTOR_IMAGE_FOLDER) };
    if (file.type.startsWith("image/")) {
      try {
        const dimensions = await loadImageDimensions(file);
        payload.width = dimensions.width;
        payload.height = dimensions.height;
      } catch {
        // 浏览器读不出尺寸（特殊编码）时留空，服务端照样登记这条参考素材。
      }
    } else {
      const seconds = await loadMediaDuration(file);
      if (seconds > 0) {
        payload.duration = seconds;
      } else {
        // 绝不传 0：节点侧会把 duration<=0 的参考视频整条丢弃（静默、无报错）。
        // 服务端会兜底成 5 秒，但截取范围会偏短，所以这里明确告诉用户换文件。
        toast(`没能读出「${file.name}」的时长，已按 5 秒计入参考（可能只截取开头一段）。换成标准编码的 MP4 可以避免。`, "error");
      }
    }
    return payload;
  }

  function loadImageDimensions(file) {
    return new Promise((resolve, reject) => {
      const node = new Image();
      const objectUrl = URL.createObjectURL(file);
      node.onload = () => {
        URL.revokeObjectURL(objectUrl);
        resolve({ width: node.naturalWidth, height: node.naturalHeight });
      };
      node.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error(`无法解析图片“${file.name}”。`));
      };
      node.src = objectUrl;
    });
  }

  async function validateReferenceFiles(requireVisual = true, media = null, mixed = hybrid.active()) {
    const images = media?.images || state.referenceImages;
    const videos = media?.videos || state.referenceVideos;
    const audios = media?.audios || state.referenceAudios;
    const total = images.length + videos.length + audios.length;
    // 全能参考按官方端口能力保留 9 张图片、3 段视频和 3 段音频；全部素材合计最多 12 个。
    // 混合导演台分镜分别采样，素材池可容纳一张角色图和十二张分镜图。
    const maxImages = mixed ? 13 : 9;
    if (images.length > maxImages) throw new Error("参考图片最多 " + maxImages + " 张，请先移除多余的图片。");
    if (videos.length > 3) throw new Error("全能参考模式最多上传 3 段视频。");
    if (audios.length > 3) throw new Error("全能参考模式最多上传 3 段音频。");
    if (!mixed && total > 12) throw new Error("图片、视频和音频参考素材合计不能超过 12 个。");
    if (requireVisual && !images.length && !videos.length) throw new Error("音频不能单独提交，请至少上传一张图片或一段视频。");

    for (const file of images) {
      if (!file.type.startsWith("image/")) throw new Error(`“${file.name}”不是图片文件。`);
      if (file.size > 30 * 1024 * 1024) throw new Error(`图片“${file.name}”超过 30MB。`);
      const { width, height } = await loadImageDimensions(file);
      const ratio = width / height;
      if (width < 256 || width > 5760 || height < 256 || height > 5760) throw new Error(`图片“${file.name}”的宽高必须在 256~5760 像素范围内。`);
      if (ratio < 0.4 || ratio > 2.5) throw new Error(`图片“${file.name}”的宽高比必须在 5:2 到 2:5 范围内。`);
    }

    for (const file of videos) {
      if (!file.type.startsWith("video/")) throw new Error(`“${file.name}”不是视频文件。`);
      if (file.size > 50 * 1024 * 1024) throw new Error(`视频“${file.name}”超过 50MB。`);
    }

    for (const file of audios) {
      if (!file.type.startsWith("audio/")) throw new Error(`“${file.name}”不是音频文件。`);
      if (file.size > 15 * 1024 * 1024) throw new Error(`音频“${file.name}”超过 15MB。`);
    }
  }

  function renderReferenceFiles() {
    const render = (container, files, label, type) => {
      if (!container) return;
      container.querySelectorAll("[data-preview-url]").forEach((node) => {
        URL.revokeObjectURL(node.dataset.previewUrl);
      });
      container.replaceChildren();
      files.forEach((file, index) => {
        const item = document.createElement("div");
        item.className = "reference-file-item";
        item.title = `${label}：${file.name}`;

        const preview = document.createElement("div");
        preview.className = `reference-preview reference-preview-${type}`;
        const previewUrl = URL.createObjectURL(file);
        let media;
        if (type === "images") {
          media = document.createElement("img");
          media.alt = `${label}预览：${file.name}`;
        } else if (type === "videos") {
          media = document.createElement("video");
          media.muted = true;
          media.playsInline = true;
          media.preload = "metadata";
        } else {
          media = document.createElement("audio");
          media.controls = true;
          media.preload = "metadata";
        }
        media.src = previewUrl;
        media.dataset.previewUrl = previewUrl;
        preview.appendChild(media);

        const info = document.createElement("div");
        info.className = "reference-file-info";
        const name = document.createElement("strong");
        name.textContent = file.name;
        const size = document.createElement("small");
        size.textContent = formatFileSize(file.size);
        info.append(name, size);

        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "reference-remove-button";
        remove.textContent = "移除";
        remove.title = `移除${label}：${file.name}`;
        remove.addEventListener("click", () => {
          state[type === "images" ? "referenceImages" : type === "videos" ? "referenceVideos" : "referenceAudios"].splice(index, 1);
          if (hybrid.active()) hybrid.invalidate();
          renderReferenceFiles();
          // 素材池变了：导演台分段里的素材勾选器要跟着重建，被删掉的文件不再出现在候选里。
          renderDirectorSegments();
        });

        item.append(preview, info, remove);
        container.appendChild(item);
      });
    };
    render(elements.referenceImagesList, state.referenceImages, "图片", "images");
    render(elements.referenceVideosList, state.referenceVideos, "视频", "videos");
    render(elements.referenceAudiosList, state.referenceAudios, "音频", "audios");
  }

  function formatFileSize(bytes) {
    const value = Number(bytes) || 0;
    if (value < 1024 * 1024) return `${Math.max(1, Math.round(value / 1024))} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function setReferenceFiles(type, files) {
    const accepted = Array.from(files || []);
    const target = type === "images" ? "referenceImages" : type === "videos" ? "referenceVideos" : "referenceAudios";
    const input = type === "images" ? elements.referenceImagesInput : type === "videos" ? elements.referenceVideosInput : elements.referenceAudiosInput;
    const previous = [...state[target]];

    // 同类型素材采用追加方式，保留之前已经添加的文件，方便逐步补充和调整参考列表。
    state[target] = [...previous, ...uniqueDisplayFiles(previous, accepted)];
    try {
      await validateReferenceFiles(false);
    } catch (error) {
      state[target] = previous;
      renderReferenceFiles();
      if (input) input.value = "";
      toast(error.message, "error");
      return false;
    }

    // 清空原生文件选择器，确保下次选择同一个文件时仍能触发 change 事件。
    if (input) input.value = "";
    if (hybrid.active()) hybrid.invalidate();
    renderReferenceFiles();
    // 新增素材后重建导演台分段卡，让「本段参考图片 / 音频」的候选项立即出现。
    renderDirectorSegments();
    return true;
  }
  function replaceReferences(media) {
    state.referenceImages = media.images;
    state.referenceVideos = media.videos;
    state.referenceAudios = media.audios;
    if (hybrid.active()) hybrid.invalidate();
    renderReferenceFiles();
    renderDirectorSegments();
  }
  return { uploadMedia, uploadDirectorAsset, validateReferenceFiles, setReferenceFiles, replaceReferences };
}
