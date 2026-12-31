// Resolve original files locally. Only the composer can send new previews to the LLM.
const groupWords=/这些|那些|这几|那几|所有|全部|整组|[这那一][组批套]|一起|[2-9两二三四五六七八九十]张(?:参考图|图片?|照片)/u;
const collectTurn=row=>row?.imageStatus && (row.imageOnly || /^(?:这是|还有|再发|补充|再补|第[一二三四五六七八九十\d]+[组批张]|下面是|这里是).{0,24}(?:图|照片|参考|人设|场景|角色|附件)/u.test(row.pair?.[0]?.content || ""));
const videoRequest=text=>/(?:生成|做|拍|制作|剪|出|编排|策划|创作|来|转成|变成|改成).{0,36}(?:视频|动画|短片|电影|长片|片子|分镜|秒钟?|[0-9]s\b)|图生视频|动起来|长视频导演台/iu.test(text)
  && !/为什么|怎么又|没用|没参考|看不出|有没有|如何|怎么做|怎么用|失败|不相关|没关系|不像|发给|(?:视频|动画)(?:封面|海报)/u.test(text);
export function excludesUploads(text) {
  return /(?:别用|别再用|不(?:要|再|想|需要)?(?:再)?(?:用|使用|参考|带|沿用)|无需|取消|忽略|清空|忘掉)[^，,。！？!?\n]{0,12}(?:图|照片|附件|素材)|(?:图片?|照片|附件|素材).{0,6}(?:不用|别用|不要用|不参考)|纯文(?:字|本|生)|(?:只用|仅用)文字/u.test(text);
}

// "用之前那 9 张参考图" after a separate five-image job must not select
// the five. Count source images only, never an output count or a shot index.
export function requestedImageCount(text) {
  const match=/(?:之前|刚才|前面|上面|给你|发的|上传的|这|那|用|参考|根据|结合|按照|拿|把)[的这那一共前面总计所有全部]{0,10}(\d{1,2}|[两二三四五六七八九十])张(?:图片?|照片|参考图|原图)/u.exec(text);
  if (!match) return 0;
  return Number(match[1]) || "〇一二三四五六七八九十".indexOf(match[1].replace("两","二"));
}

// Keep the reference set when revising the immediately preceding film.
// A workbench pool or an unrelated conversation is never a fallback.
function reviseVideo(text,history,submitted) {
  if (/(?:画一|画个|生图|出图|出一张|壁纸|做海报|图片编辑|重新设计|换个话题)/u.test(text)) return [];
  if (/另(?:一|外)|全新|不同的|从零|换(?:一?个|成新)(?:人|主角|故事|题材|主题|场景)|不要沿用|文生视频|续接|续上|续写|续拍|追加|原片|接着拍|接着上一|为什么|怎么|有没有|能看到|没用|没参考|失败|提示词怎么|(?:视频|动画)(?:封面|海报)/u.test(text)) return [];
  const durationChange=/(?:长一点|长一些|改长|加长|更长|慢一点|慢一些|节奏.{0,8}(?:慢|稳|平缓|舒缓)|没那么(?:快|急)|别那么快|太快了|太短了|(?:改成|改为|换成|改到|拉长到|做成|延长到|调整到)(?:\d+|[一二三四五六七八九十]+)(?:秒|分钟|s))/iu.test(text);
  const sameVideo=/沿用|保持|照旧|原来|刚才|不变|重做|上[一次条]|刚刚|这一条|这条视频|这个视频/u.test(text);
  const shortRequest=/^(?:你|小梦|帮我|给我|请|再|就|这次|试试|，|,)*(?:生成|做|出|拍|来|制作)(?:一?[个条段部])?(?:长视频|长版|长片)[吧啊。！!]*$/u.test(text);
  if (!shortRequest && !(durationChange && /生成|做|改|换成|延长|调整|重拍|再来|拉长|加长|拍|节奏/u.test(text)) &&
      !(sameVideo && (videoRequest(text) || /长视频|长版|长片/u.test(text)))) return [];
  const [task,entry]=[...submitted].at(-1) || [];
  if (!task || !["ref2va","director"].includes(task.mode)) return [];
  const row=history.at(-1);
  if (!row || row.id!==entry.id || entry.storyboard) return [];
  if (row.imageSources?.length) return row.imageSources.slice();
  if (row.imageStatus || task.recipe?.referenceUsage?.counts?.some(n=>n>0)) return [row.id];
  return [];
}

export function requestedUploads(question,history,submitted) {
  const text=question.normalize("NFKC").replace(/\s+/gu,"");
  if (!text || excludesUploads(text) || /为什么|怎么又|怎么老|换个话题/u.test(text)) return [];
  const mine=/我(?:刚才|刚刚|刚|之前|上次)?(?:上传|发送|发来|发给你|发|给你|贴)(?:过|给你)?的?[这那一两几张些幅组批套所有全部\d二三四五六七八九十]*(?:图片?|照片|参考图|原图|附件|素材)/u.exec(text);
  const target=mine || /(?:刚才|刚刚|上次|前面|上面|上边|之前|这|那|上|全部|所有)(?:的)?[这那一两几张些幅组批套所有全部\d二三四五六七八九十]{0,8}(?:图片?|照片|参考图|原图|附件|素材)|(?:上|刚才那)一?张/u.exec(text);
  if (!mine && /(?:生成的|画的|你做的|刚生成|上次生成)(?!视频|短片|长片)|出的图|成图|出图结果/u.test(text)) return [];
  const video=videoRequest(text);
  const before=target && text.slice(0,target.index), after=target && text.slice(target.index+target[0].length);
  const explicit=target && (/(?:用|参考|基于|根据|按照?|拿|把|给|让|将|编辑|修改|照着|沿用|借鉴|结合|对照|按着)$/u.test(before) ||
    /^(?:来?做成|来?生成|动起来|作为|当作?|变成|改成|换成|作[首尾]帧)/u.test(after) || video);
  const follow=video && /(?:照|按|沿用|接着|接上|继续|就用|根据).{0,10}(?:上[面次]|之前|刚才|刚刚|这个|那个|原来|这套|这组|方案|分镜|参考图)|图中|图里|图片里的|参考图|原图|图[一二三四五六七八九1-9]/u.test(text);
  const latest=history.at(-1);
  // A just-sent batch followed by "做个 30 秒长视频" is one request. A
  // later unrelated message does not inherit it, nor does a fresh scene.
  const immediate=video && collectTurn(latest) && !/全新|换个|重新设计|另[一外]|从零|从头|文生视频/u.test(text);
  if (!explicit && !follow && !immediate) return reviseVideo(text,history,submitted);
  const count=requestedImageCount(text);
  if (!count && !mine && !explicit && latest?.imageSources?.length) return latest.imageSources.slice();
  const outputs=new Set();
  for (const [task,entry] of submitted) if (task.mode?.startsWith("qwen-")) outputs.add(entry.id);
  for (let i=history.length-1;i>=0;i--) {
    if (!mine && outputs.has(history[i].id)) return [];
    if (history[i].imageStatus) {
      let j=i;
      const size=row=>row.previews?.length || row.attachmentCount || 0;
      let total=size(history[i]);
      if (immediate && !explicit || groupWords.test(text)) {
        while ((!count || total<count) && j>0 && collectTurn(history[j]) && collectTurn(history[j-1]) && !outputs.has(history[j-1].id)) {
          total+=size(history[--j]);
        }
      }
      if (!count || !total || count===total) return history.slice(j,i+1).map(row=>row.id);
      if (!/之前|前面|上面|刚才|我发|我上传/u.test(text)) return [];
      continue;
    }
    if (history[i].attachmentCount) return [];
  }
  return [];
}

// These references come from a known workstation job's API graph, never from
// chat text, a provider-suggested input path or a persisted browser thumbnail.
export function originalInputs(graph,mode) {
  const missing=()=>{throw new Error("原任务没有完整的参考图记录，请重新添加原图。");};
  let files=[];
  if (mode==="ref2va") {
    const node=graph?.["136"];
    if (node?.class_type!=="MiniMaxH3ReferenceToVideo") missing();
    const keys=Object.keys(node.inputs).filter(k=>k.startsWith("ref_images."));
    files=keys.map((_,i)=>{
      const link=node.inputs["ref_images.ref_image_"+i];
      const loader=Array.isArray(link) && link[1]===0 && graph[link[0]];
      if (loader?.class_type!=="LoadImage") missing();
      return loader.inputs.image;
    });
  } else if (mode==="director") {
    const planners=Object.values(graph || {}).filter(n=>n.class_type==="MiniMaxH3TimelinePlanner");
    for (const node of planners) {
      const timeline=JSON.parse(node.inputs.timeline_data);
      for (const shot of timeline.segmentConfig.segments) {
        const selected=shot.images.map(id=>timeline.images.find(x=>x.id===id)?.file);
        if (!selected.length || files.length && (selected.length!==files.length || selected.some((f,i)=>f!==files[i]))) missing();
        files=selected;
      }
    }
  }
  if (!files.length || files.length>9 || new Set(files).size!==files.length) missing();
  return files.map(file=>{
    const folder=mode==="director" ? "minimax_h3_timeline_director" : "";
    const filename=typeof file==="string" && file.split("/").at(-1);
    if (!/^h3-(?:\d{1,10}-){3}\d{1,10}\.(png|jpg|jpeg|webp)$/i.test(filename) ||
        file!==[folder,filename].filter(Boolean).join("/")) missing();
    return {filename,subfolder:folder,type:"input"};
  });
}
