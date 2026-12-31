import { hybridDurations } from "./hybrid-director.js?v=20261230-9";
import { validatePlan } from "./assistant-plan.js?v=20261231-2";
import { uniqueDisplayFiles } from "./task-tools.js?v=20261229-4";

const pause = () => new Promise(resolve => setTimeout(resolve,650));
const transition = (plan,shot,i) => i ? shot?.transition || plan.strategy || "auto" : "start";
export const shotCount = plan => plan.shots?.length || hybridDurations(plan.duration,plan.shotCount).length;
export const needsStoryboardPlan = plan => !plan.shots || plan.shots.some((row,i) => transition(plan,row,i) === "auto");

// The provider supplies creative text, never an executable list of jobs or paths.
// Resolve all decisions before spending GPU time, including fixed cuts with no text.
export async function completeStoryboard(plan, defaults, request) {
  if (!plan.storyboard || plan.mode !== "director") throw new Error("请选择角色分镜成片。");
  const segments = (plan.shots || hybridDurations(plan.duration,plan.shotCount).map(duration => ({duration})))
    .map((s,i) => ({duration:s.duration,transition:transition(plan,s,i),pictures:2,prompt:s.prompt || ""}));
  const options = {totalSeconds:plan.duration,strategy:plan.strategy || "auto",context:plan.context || "",
    noMusic:plan.noMusic ?? defaults.noMusic,overlap:plan.overlap ?? defaults.overlap,assembly:plan.assembly ?? defaults.assembly};
  let response;
  if (needsStoryboardPlan(plan)) {
    response = await request({storyboard:true,story:plan.prompt,options,segments});
    if (response?.shots?.length !== segments.length) throw new Error("补全的分镜数量与整片不符，请重新编排。");
  }
  const characterPrompt = plan.characterPrompt || response?.characterPrompt;
  const shots = segments.map((s,i) => {
    const old = plan.shots?.[i], row = response?.shots[i];
    const choice = s.transition === "auto" ? row?.transition : s.transition;
    if (i && !["cut","continue"].includes(choice)) throw new Error("第 "+(i+1)+" 镜没有明确的衔接方式。");
    const imagePrompt = old?.imagePrompt || row?.imagePrompt;
    return {title:old?.title || row?.title || "镜头 "+(i+1),duration:s.duration,transition:choice,
      prompt:s.prompt || row?.prompt,...(imagePrompt ? {imagePrompt} : {})};
  });
  return validatePlan({...plan,...(characterPrompt ? {characterPrompt} : {}),shots});
}

function visualText(text) {
  return text.split(/(?:overall_soundscape|non_diegetic_music|声音设计|环境音效|背景音乐)\s*[:：]/i)[0]
    .replace(/(?:subject_definitions|summary|detailed_description|retention_analysis)\s*[:：]|\[reference generation\]|\[Shot \d+\]|<Picture \d+>/gi,"")
    .trim().slice(0,1800);
}

export function storyboardPrompts(plan, hasInput) {
  const look = plan.context?.trim();
  const master = [hasInput ? "依据输入参考图保留人物身份与造型，绘制角色定稿。" : "创作统一画风的角色定稿。",
    plan.characterPrompt || visualText(plan.prompt), look,
    "单幅完整场景，主要角色在同一画面中各出现一次，人物轮廓分明，五官、服饰、配色和道具清晰。不要拼图、分栏、文字或水印。"];
  const frames = plan.shots.map(s => [
    "把输入的角色定稿改成一张全画幅电影关键帧。保持画风、脸型、发型、服装配色、道具和人物身份，按本镜内容重新构图，只画本镜出场者。",
    look, s.imagePrompt || visualText(s.prompt) || s.title,
    "定格最有辨识度的动作瞬间，背景和光源完整，空间方向清楚。不要多格、文字、字幕或水印。"
  ]);
  return [master,...frames].map(lines => lines.filter(Boolean).join("\n"));
}

// Bind only files returned by this run. A provider cannot pick arbitrary files
// from the workstation or address another shot's reference by number.
export function bindStoryboard(shots, images) {
  if (images.length !== shots.length+1 || new Set(images.map(f => f.name)).size !== images.length) {
    throw new Error("角色图或分镜图不完整，已停止交给 H3。");
  }
  return shots.map((shot,i) => {
    const reference = "以 <Picture 1> 锁定人物身份和造型，以 <Picture 2> 为本镜构图、姿势与光线参考。";
    const motion = shot.transition === "continue" ? "承接上一镜尾部的位置与运动方向，向本镜动作推进，不回放。" : "";
    const raw = shot.prompt.trim();
    const prompt = /^subject_definitions\s*[:：]/i.test(raw)
      ? raw.replace(/^subject_definitions\s*[:：]/i,"subject_definitions:\n"+reference+motion+"\n")
      : "subject_definitions:\n"+reference+motion+"\n"+
        (/^summary\s*[:：]/i.test(raw) ? raw :
          "summary: [reference generation] "+(shot.title || "连续动作")+"\ndetailed_description:\n[Shot 1] "+raw);
    return {...shot,prompt,imageNames:[images[0].name,images[i+1].name]};
  });
}

// A session belongs to a single card and a frozen server/profile. It retains a
// submitted job across a pause, so continuing cannot enqueue that job twice.
export function storyboardSession({prompts, inputs, render, finish, guard, validate, tasks, result, read, wait = pause}) {
  const images = [];
  let pending = null, stopped = false, submitting = false, done = false;
  function checkpoint() {
    if (stopped) throw new Error("已暂停后续步骤。已提交的任务仍可在工作台查看。");
    guard();
  }
  async function run({status, preview, sending}) {
    if (done || submitting) throw new Error("已提交或未确认队列状态，请先检查工作台任务。");
    stopped = false;
    checkpoint();
    for (let i=images.length; i<prompts.length; i++) {
      const label = i ? "分镜 "+i+" / "+(prompts.length-1) : "角色定稿";
      const report = msg => status(i,label,msg);
      if (!pending) {
        const output = await render(i,prompts[i],i ? [images[0]] : inputs,false,checkpoint,report,() => { submitting=true; });
        pending = output.task;
        submitting = false;
      }
      while (true) {
        checkpoint();
        if (!tasks().includes(pending)) throw new Error(label+"的任务记录已移除，已停止后续生成。");
        if (pending.status === "success") break;
        if (["failed","cancelled","stopped"].includes(pending.status)) {
          const message = pending.message || "生成中断";
          if (!pending.pollingStopped) pending = null;
          throw new Error(label+"未完成。"+message);
        }
        report(pending.message || "等待 Qwen 输出…");
        await wait();
      }
      const output = result(pending);
      if (!output?.image) {
        pending=null;
        throw new Error(label+"没有可用成图，已停止。继续制作将重画这一张。");
      }
      report("正在核对成图…");
      const file = await read(output);
      try { await validate(file); }
      catch (error) {
        pending=null;
        throw new Error(label+"无法用作参考图。"+error.message+" 继续制作将重画这一张。");
      }
      checkpoint();
      images.push(...uniqueDisplayFiles(images,[file]));
      const completed = pending;
      pending = null;
      preview(i,output,completed);
    }
    checkpoint();
    status(images.length,"H3 长视频导演台","核对分镜、素材与成片时长…");
    const film = await finish(images.slice(),checkpoint,() => { submitting=true; sending(); });
    done = true;
    return film;
  }
  return {run, stop:()=>{ stopped=true; }, uncertain:()=>submitting && !done};
}
