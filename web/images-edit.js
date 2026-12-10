import { app } from "../../scripts/app.js";
import { imageWorkflows as workflows, registerImageWorkflow } from "./workflow-registry.js";
import "./minimax-h3-image.js";
import "./qwen-image-21-ref2i.js";
import { api } from "../../scripts/api.js";
import { adjustmentEditor, applyRegionResult, expandEditor, prepareEdit, regionEditor } from "./edit-tools.js";
import { deleteProject, listProjects, readProject, writeProject } from "./projects.js";
import { backgroundOptions, backgroundPicker } from "./background-picker.js";
import { textEditor } from "./text-editor.js";
import { typographyEditor } from "./typography-editor.js";
import { filterEditor } from "./filter-editor.js";
import { portraitEditor } from "./portrait-editor.js";
import { cutoutEditor } from "./cutout-editor.js";
import { brushEditor } from "./brush-editor.js";
import { stickerEditor } from "./sticker-editor.js";
import { borderEditor } from "./border-editor.js";
import { exportIdPhoto, idPhotoEditor } from "./id-photo-editor.js";
import { memberMarkup, mountMemberCenter } from "./member-center.js";

const keyStorage = "ComfyUI-ImagesEdit.memberApiKey";
const legacyKeyStorage = "ComfyUI-ImagesEdit.apiKey";
const keyPattern = /^[!-~]{1,512}$/;
const gptImage = /^api:(?:[^/]+\/)?gpt-(?:4o-)?image(?:$|[-_.])/i;
const maxImageBytes = 25 * 1024 * 1024;
const maxEditImages = 16;
const maxEditPartBytes = 20 * 1024 * 1024;
const maxEditBytes = 100 * 1024 * 1024;
let apiKey = "";
try {
    localStorage.removeItem(legacyKeyStorage);
} catch {
    // Browser storage can be disabled.
}
let active;

export { registerImageWorkflow };

class GatewayRequestError extends Error {
    constructor(detail, status) {
        super(detail ?? `图像请求失败（HTTP ${status}）`);
        this.hasDetail = Boolean(detail);
        this.status = status;
    }
}

function isConnectionError(error) {
    return error instanceof TypeError || error.name === "TimeoutError" || error.name === "AbortError";
}

async function gatewayRequest(action, key, body, json = false) {
    const headers = { "X-ImagesEdit-Key": key };
    if (json) headers["Content-Type"] = "application/json";
    // A status request can spend 90 s querying the gateway and 120 s downloading its result.
    const timeoutMs = action === "models" ? 105_000 : 240_000;
    const response = await api.fetchApi(`/images-edit/gpt/${action}`, { method: "POST", headers, body, timeoutMs });
    if (!response.ok) {
        const detail = await response.json().catch(() => null);
        throw new GatewayRequestError(detail?.error, response.status);
    }
    return response;
}

const gpt = {
    async run({ mode, model, prompt, image, size, quality, onStatus, edit }) {
        const key = apiKey;
        if (!key) throw new Error("请先登录会员中心");
        const input = edit ? await prepareEdit(image, prompt, edit) : { image, prompt, references: [] };
        let instructions = input.prompt;
        if (mode === "edit") {
            const references = edit?.references ?? [];
            // The original and any markup preview precede the user's numbered references.
            const firstReference = 2 + input.references.length - references.length;
            const labels = ["「图1」对应第1张输入图（待修改的原图）"];
            for (const [index, { number }] of references.entries()) {
                labels.push(`「图${number}」对应第${firstReference + index}张输入图`);
            }
            instructions = `${labels.join("，")}。\n\n${instructions}`;
        }
        const data = new FormData();
        data.append("model", model);
        data.append("prompt", instructions);
        data.append("size", size);
        data.append("quality", quality);
        if (mode === "edit") {
            if (input.references.length >= maxEditImages) throw new Error(`原图、标注图和参考图合计最多 ${maxEditImages} 张`);
            const files = [input.image, ...input.references, ...(input.mask ? [input.mask] : [])];
            if (files.some(file => file.size > maxEditPartBytes)) throw new Error("修图素材单张不能超过 20 MB，请缩小大图后重试");
            if (files.reduce((bytes, file) => bytes + file.size, 0) > maxEditBytes) throw new Error("修图素材合计不能超过 100 MB，请减少参考图");
            data.append("image", input.image, input.image.name || "source.png");
            for (const file of input.references) data.append("reference", file, file.name || "annotation.png");
            if (input.mask) data.append("mask", input.mask, "mask.png");
            if (input.transparent) data.append("background", "transparent");
        }
        onStatus(mode === "edit" ? "正在提交图片" : "正在提交提示词");
        let task_id;
        try {
            ({ task_id } = await (await gatewayRequest(mode, key, data)).json());
        } catch (error) {
            if (error instanceof GatewayRequestError && error.hasDetail) throw error;
            if (!isConnectionError(error) && ![502, 503, 504].includes(error.status)) throw error;
            throw new Error("未收到任务确认，请先到网关确认是否已受理，避免重复提交");
        }
        const deadline = Date.now() + 30 * 60 * 1000;
        let failures = 0;
        onStatus("等待网关处理");
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, Math.min(3000 * 2 ** failures, deadline - Date.now())));
            if (Date.now() >= deadline) break;
            try {
                const response = await gatewayRequest("status", key, JSON.stringify({ task_id }), true);
                if (response.headers.get("Content-Type")?.startsWith("image/")) return [await response.blob()];
                if (failures) onStatus("等待网关处理");
                failures = 0;
            } catch (error) {
                if (!isConnectionError(error) && ![429, 503, 504].includes(error.status)) throw error;
                if (++failures > 3) throw new Error(`查询或下载暂时失败，请在网关查看任务 ${task_id}，无需重新提交`);
                onStatus(`查询或下载暂时中断，正在重试（${failures}/3）`);
            }
        }
        throw new Error(`等待超时，请在网关查看任务 ${task_id}`);
    },
};

function choices(consoleNode, mode, imageModels) {
    const result = imageModels.filter(item => item.modes.includes(mode)).map(({ id }) => ({ id: `api:${id}`, model: id, label: id, provider: gpt }));
    for (const input of consoleNode.inputs ?? []) {
        if (input.link == null || input.type !== "IMAGES_EDIT_WORKFLOW") continue;
        const link = consoleNode.graph.links.get(input.link);
        const node = link && consoleNode.graph.getNodeById(link.origin_id);
        const provider = node && workflows.get(node.type);
        const id = `node:${node?.id}`;
        if (provider?.modes.includes(mode) && !result.some(item => item.id === id)) {
            const label = mode === "generate" ? provider.generateLabel ?? provider.label : provider.label;
            result.push({ id, node, provider, label });
        }
    }
    return result;
}

const icon = (paths, size = 18) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const imageIcon = '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m21 16-5-5L6 21"/>';
const spark = '<path d="M9 3 7.4 7.4 3 9l4.4 1.6L9 15l1.6-4.4L15 9l-4.4-1.6L9 3Zm9 9-1 3-3 1 3 1 1 3 1-3 3-1-3-1-1-3Z"/>';
const editIcon = '<path d="m14 5 5 5M4 20l4-.8L21 6.3 17.7 3 4.8 16 4 20Z"/>';
const upload = '<path d="M12 16V4m-4 4 4-4 4 4M4 16v4h16v-4"/>';
const close = '<path d="m6 6 12 12M18 6 6 18"/>';
const compare = '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 3v18m-5-9h2m6 0h2"/>';
const trash = '<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M5 6l1 13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-13M10 10v7m4-7v7"/>';
const download = '<path d="M12 3v12m-4-4 4 4 4-4M4 17v4h16v-4"/>';
const refresh = '<path d="M20 7v5h-5M4 17v-5h5M20 12a8 8 0 0 0-13.5-5.7M4 12a8 8 0 0 0 13.5 5.7"/>';

const enhanceScenes = {
    product: { label: "商品图", detail: "材质与边缘", prompt: "优先恢复商品轮廓、表面纹理和包装细节，准确保留品牌标识、商品颜色与包装文字。" },
    text: { label: "文字图表", detail: "字形与线条", prompt: "优先提高文字、数字、图表线条和刻度的可读性，保留原有排版和内容，无法辨认的字符不要猜写。" },
    portrait: { label: "人像", detail: "五官与发丝", prompt: "优先改善眼睛、五官和发丝的清晰度，保留肤色、皮肤纹理、表情与人物的辨识特征，避免过度磨皮。" },
    blur: { label: "高糊图", detail: "去模糊与色块", prompt: "优先减轻明显的失焦、运动模糊和压缩块，依据可辨认的结构恢复主要轮廓，避免在模糊区域凭空补画。" },
    anime: { label: "游戏动漫", detail: "线稿与色块", prompt: "优先清理锯齿和杂色，恢复游戏或动漫的线稿、图形边缘和色块，保持原有画风、角色造型与界面布局。" },
    vintage: { label: "老照片", detail: "划痕与颗粒", prompt: "优先减淡老照片的划痕、斑点和粗颗粒，清晰呈现人物及背景，保留原有年代质感和黑白或彩色状态。" },
};

const markup = `
<dialog class="workbench" aria-labelledby="title">
    <header>
        <div class="brand"><span class="brand-icon">${icon(imageIcon, 20)}</span><div class="brand-title"><h1 id="title">图像工作台</h1><p id="project-name">未命名项目</p></div></div>
        <div class="header-tools">
            <button id="member-entry" type="button" aria-haspopup="dialog">会员中心</button>
            <div class="project-tools" role="group" aria-label="项目操作">
                <button id="new-project" type="button">新建</button>
                <button id="open-project" type="button">打开</button>
                <button id="save-project" type="button">保存</button>
            </div>
            <button data-import>${icon(upload, 16)} 导入图片</button>
            <button id="exit" class="icon" title="返回 ComfyUI" aria-label="返回 ComfyUI">${icon(close)}</button>
        </div>
    </header>
    <main>
        <nav aria-label="工具">
            <button data-mode="generate" aria-pressed="true">${icon(spark, 22)}<span>AI 生图</span></button>
            <button data-mode="edit" aria-pressed="false">${icon(editIcon, 22)}<span>AI 修图</span></button>
            <div class="image-tools" role="group" aria-label="图像编辑工具">
                <button id="adjust" type="button" aria-pressed="false">${icon('<path d="M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11"/><circle cx="10" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="8" cy="18" r="2"/>', 22)}<span>调整</span></button>
                <button id="filter" type="button" aria-pressed="false">${icon('<circle cx="12" cy="8" r="5"/><circle cx="8" cy="15" r="5"/><circle cx="16" cy="15" r="5"/>', 22)}<span>滤镜调色</span></button>
                <button id="portrait" type="button" aria-pressed="false">${icon('<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2"/>', 22)}<span>人像</span></button>
                <button id="typography" type="button" aria-pressed="false">${icon('<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M7 9V7h10v2m-5-2v10m-2 0h4"/>', 22)}<span>文字</span></button>
                <button id="cutout" type="button" aria-pressed="false">${icon('<path d="M8 19a8 8 0 1 1 11-10"/><path d="M20 12v1m-1 3-.6.8m-2.5 2-.9.5m-3 .7h-1"/>', 22)}<span>抠图</span></button>
                <button id="brush" type="button" aria-pressed="false">${icon('<path d="m11 10 7.8-7.3a1.8 1.8 0 0 1 2.5 2.5L14 13m-3-3 3 3-4 4-3-3zM8 15c-2-1-4 .4-4 2.5 0 1.5-.7 2.5-2 3.5 3.8.5 7.8.5 8-3.7"/>', 22)}<span>画笔</span></button>
                <button id="sticker" type="button" aria-pressed="false">${icon('<path d="M13 21a9 9 0 1 1 8-9z"/><path d="M13 21v-4a5 5 0 0 1 5-5h3"/>', 22)}<span>贴纸</span></button>
                <button id="border" type="button" aria-pressed="false">${icon('<rect x="3" y="3" width="18" height="18" rx="3"/><rect x="7" y="7" width="10" height="10" rx="1"/>', 22)}<span>边框</span></button>
                <button id="background" type="button" aria-pressed="false">${icon('<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m3 11 8-8M4 17 17 4M7 21 21 7m-7 14 7-7"/>', 22)}<span>背景</span></button>
                <button id="id-photo" type="button" aria-pressed="false">${icon('<rect x="5" y="3" width="14" height="18" rx="2"/><circle cx="12" cy="9" r="3"/><path d="M8 17c.8-2 2.1-3 4-3s3.2 1 4 3"/>', 22)}<span>证件照</span></button>
            </div>
        </nav>
        <section class="workspace" aria-label="图像画布">
            <div class="canvas" id="canvas">
                <div id="empty" class="empty">
                    <span class="empty-icon">${icon(imageIcon, 34)}</span>
                    <strong>拖入图片</strong>
                    <button data-import>${icon(upload, 16)} 选择图片</button>
                </div>
                <div id="preview-stage" class="preview-stage" hidden>
                    <div id="preview-frame" class="preview-frame">
                        <div class="preview-layer" id="after-layer"><img id="preview" alt="当前图片" draggable="false"><canvas id="filter-preview" aria-label="滤镜调色预览" hidden></canvas><canvas id="portrait-preview" aria-label="人像效果预览" hidden></canvas><canvas id="typography-preview" tabindex="0" aria-label="文字图层预览，可用方向键移动选中的文字" hidden></canvas><canvas id="cutout-preview" aria-label="抠图预览" hidden></canvas><canvas id="brush-preview" tabindex="0" aria-label="画笔预览" hidden></canvas><canvas id="sticker-preview" tabindex="0" aria-label="贴纸画布，可用方向键移动选中贴纸" hidden></canvas><canvas id="border-preview" aria-label="边框预览" hidden></canvas></div>
                        <div class="preview-layer" id="before-layer" hidden><img id="compare-before" alt="修改前的图片" draggable="false"></div>
                        <span id="before-tag" class="compare-tag" hidden>修改前</span>
                        <span id="after-tag" class="compare-tag" hidden>修改后</span>
                        <div id="compare-divider" role="slider" tabindex="0" aria-label="修改前后对比分割线" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50" hidden>${icon('<path d="m9 6-6 6 6 6m6-12 6 6-6 6"/>', 18)}</div>
                    </div>
                </div>
            </div>
            <div class="canvas-bar">
                <span id="dimensions">未选中图片</span>
                <div class="canvas-actions">
                    <div class="zoom-controls" id="zoom-controls" role="group" aria-label="预览缩放" hidden>
                        <button id="zoom-out" type="button" aria-label="缩小预览" title="缩小预览">−</button>
                        <button id="zoom-fit" type="button" aria-label="适应画布" title="适应画布">100%</button>
                        <button id="zoom-in" type="button" aria-label="放大预览" title="放大预览">+</button>
                    </div>
                    <button id="continue" disabled>${icon(editIcon, 16)} 继续修改</button>
                    <button id="compare" class="icon" disabled aria-pressed="false" aria-label="对比修改前后" title="对比修改前后">${icon(compare)}</button>
                    <a id="download" class="icon" aria-label="下载当前图片" title="下载当前图片" hidden>${icon(download)}</a>
                </div>
            </div>
            <div class="versions-bar">
                <div class="versions-heading"><h2>图片版本</h2><span id="count">0</span></div>
                <div id="versions" class="versions"></div>
            </div>
        </section>
        <aside>
            <section id="filter-panel" aria-label="滤镜调色" hidden></section>
            <section id="portrait-panel" aria-label="人像" hidden></section>
            <section id="typography-panel" aria-label="文字" hidden></section>
            <section id="cutout-panel" aria-label="抠图" hidden></section>
            <section id="brush-panel" aria-label="画笔" hidden></section>
            <section id="sticker-panel" aria-label="贴纸" hidden></section>
            <section id="border-panel" aria-label="边框" hidden></section>
            <section id="id-photo-panel" aria-label="证件照" hidden></section>
            <section id="adjust-panel" class="adjust-panel" aria-labelledby="adjust-heading" hidden>
                <h2 id="adjust-heading">基础调整</h2>
                <button type="button" data-adjust="crop">裁剪 <span aria-hidden="true">›</span></button>
                <button type="button" data-adjust="rotate">旋转／矫正 <span aria-hidden="true">›</span></button>
                <button type="button" data-adjust="resize">改尺寸／比例 <span aria-hidden="true">›</span></button>
                <h2>高级调整</h2>
                <button id="erase-tool" type="button">消除笔 <span aria-hidden="true">›</span></button>
                <button id="enhance-tool" type="button" aria-controls="enhance-options" aria-expanded="false">AI 变清晰 <span aria-hidden="true">›</span></button>
                <div id="enhance-options" class="enhance-options" hidden>
                    <div class="enhance-modes" role="group" aria-label="清晰化模式">
                        <button type="button" data-enhance-mode="general" aria-pressed="true">通用</button>
                        <button type="button" data-enhance-mode="scene" aria-pressed="false">场景</button>
                    </div>
                    <div id="enhance-scene-options" hidden>
                        <div class="enhance-scenes" role="group" aria-label="增强场景">
                            ${Object.entries(enhanceScenes).map(([id, { label, detail }]) => `
                            <button type="button" data-enhance-scene="${id}" aria-pressed="false"><strong>${label}</strong><small>${detail}</small></button>`).join("")}
                        </div>
                        <button id="enhance-reset" type="button" aria-label="重置场景">重置</button>
                    </div>
                    <label for="enhance-model">模型</label>
                    <div class="model-picker"><select id="enhance-model"></select><button id="enhance-refresh" type="button" class="icon" title="刷新图片模型" aria-label="刷新图片模型">${icon(refresh, 16)}</button></div>
                    <small>云端处理 · 发送当前图片</small>
                    <button id="enhance-run" type="button" class="primary">开始变清晰</button>
                    <p id="enhance-status" role="status"></p>
                </div>
                <button id="text-tool" type="button">无痕改字 <span aria-hidden="true">›</span></button>
                <button id="background-tool" type="button">AI 换背景 <span aria-hidden="true">›</span></button>
                <p id="adjust-hint" role="status"></p>
            </section>
            <section id="background-panel" aria-labelledby="bg-title" hidden>
                <h2 id="bg-title">AI 换背景</h2>
                <fieldset id="bg-fields">
                    <label for="bg-size">画布比例 / 尺寸</label><select id="bg-size"></select>
                    <label for="bg-model">图片编辑模型</label>
                    <div class="model-picker"><select id="bg-model"></select><button id="bg-refresh" type="button" class="icon" aria-label="刷新背景模型" title="刷新背景模型">${icon(refresh, 16)}</button></div>
                    ${backgroundOptions}
                </fieldset>
                <div class="bg-actions"><button id="bg-run" type="button" class="primary run">立即生成</button>
                    <small id="bg-hint"></small><p id="bg-status" role="status"></p>
                </div>
            </section>
            <form id="form">
                <h2 id="mode-title">AI 生图</h2>
                <label for="model-provider">模型 / 工作流</label>
                <select id="model-provider"></select>
                <label id="model-label" for="model">模型 / 工作流</label>
                <div id="model-picker" class="model-picker"><select id="model"></select><button id="refresh-models" type="button" class="icon" title="刷新图片模型" aria-label="刷新图片模型">${icon(refresh, 16)}</button></div>
                <small id="model-message" role="status" hidden></small>
                <div class="source" id="source" hidden><span id="source-placeholder">未选中原图</span><img id="source-thumb" alt="待修改图片" hidden><strong id="source-number" class="source-number" hidden>图1</strong><span id="source-name"></span></div>
                <fieldset id="edit-tools" class="edit-tools" hidden>
                    <legend>修图工具</legend>
                    <label>修改方式<select id="edit-tool">
                        <option value="prompt">文字修改</option>
                        <option value="mask">局部蒙版</option>
                        <option value="markup">圈画标注</option>
                        <option value="expand">四周扩图</option>
                    </select></label>
                    <div class="region-actions" id="region-actions" hidden>
                        <button id="draw-region" type="button">${icon(editIcon, 16)} 绘制选区</button>
                        <button id="remove-region" type="button" hidden>清除</button>
                    </div>
                    <p id="markup-summary" hidden></p>
                    <button id="add-references" type="button">${icon(upload, 16)} 添加参考图</button>
                    <small id="reference-markup-hint" hidden>标注图占用图2，添加的参考图从图3开始。</small>
                    <ul id="reference-list" class="reference-list" aria-label="参考图" hidden></ul>
                    <label class="check-option"><input type="checkbox" id="transparent"> 透明背景 · PNG</label>
                </fieldset>
                <label for="prompt" id="prompt-label">提示词</label>
                <textarea id="prompt" rows="6" placeholder="描述你想生成的画面"></textarea>
                <div class="options" id="gpt-options">
                    <label id="size-field">尺寸<select id="size">
                        <option value="auto">自动</option>
                        <optgroup label="1K">
                            <option value="1280x720">16:9 · 1280×720</option>
                            <option value="1024x768">4:3 · 1024×768</option>
                            <option value="1024x1024">1:1 · 1024×1024</option>
                            <option value="720x1280">9:16 · 720×1280</option>
                            <option value="768x1024">3:4 · 768×1024</option>
                            <option value="1536x1024">3:2 · 1536×1024</option>
                            <option value="1024x1536">2:3 · 1024×1536</option>
                        </optgroup>
                        <optgroup label="2K">
                            <option value="2048x1152">16:9 · 2048×1152</option>
                            <option value="2048x1536">4:3 · 2048×1536</option>
                            <option value="2048x2048">1:1 · 2048×2048</option>
                            <option value="1152x2048">9:16 · 1152×2048</option>
                            <option value="1536x2048">3:4 · 1536×2048</option>
                        </optgroup>
                        <optgroup label="4K">
                            <option value="3840x2160">16:9 · 3840×2160</option>
                            <option value="3264x2448">4:3 · 3264×2448</option>
                            <option value="2880x2880">1:1 · 2880×2880</option>
                            <option value="2160x3840">9:16 · 2160×3840</option>
                            <option value="2448x3264">3:4 · 2448×3264</option>
                        </optgroup>
                    </select></label>
                    <label>质量<select id="quality"><option value="auto">自动</option><option value="low">低</option><option value="medium">中</option><option value="high">高</option></select></label>
                </div>
                <div class="options" id="workflow-size-options" hidden>
                    <label>尺寸<select id="workflow-size"></select></label>
                </div>
                <div class="run-area">
                    <button class="primary run" id="run" type="submit">${icon(spark)} <span id="run-label">生成图片</span></button>
                    <small id="cloud">云端处理 · 发送本次提示词</small>
                    <p id="status" role="status" aria-live="polite"></p>
                </div>
            </form>
        </aside>
    </main>
    <input type="file" id="file" accept="image/png,image/jpeg,image/webp" hidden>
    <input type="file" id="reference-files" accept="image/png,image/jpeg,image/webp" multiple hidden>
    <dialog id="region-editor" class="region-editor" aria-labelledby="region-title">
        <header><h2 id="region-title">绘制局部蒙版</h2><button id="region-cancel" type="button" class="icon" aria-label="取消绘制" title="取消绘制">${icon(close)}</button></header>
        <div id="region-stage" class="region-stage">
            <img id="region-image" alt="" draggable="false">
            <canvas id="region-canvas" aria-label="选区绘图画布"></canvas>
            <canvas id="region-outline" aria-hidden="true"></canvas>
            <div id="region-brush-cursor" aria-hidden="true"></div>
        </div>
        <div class="region-toolbar">
            <label id="region-note-field" hidden>标注文字<textarea id="region-note" rows="2" placeholder="把圈内的石桥改成木桥"></textarea></label>
            <fieldset id="erase-options" hidden>
                <div class="erase-row">
                    <div role="group" aria-label="消除模式">
                        <button type="button" data-erase-mode="manual">手动</button>
                        <button type="button" data-erase-mode="auto">自动</button>
                    </div>
                    <label>模型 <select id="erase-model"></select></label>
                </div>
                <div id="erase-manual" class="erase-row">
                    <div role="group" aria-label="选区方式">
                        <button type="button" data-erase-shape="brush">涂抹</button>
                        <button type="button" data-erase-shape="box">框选</button>
                        <button type="button" data-erase-shape="lasso">圈选</button>
                        <button type="button" data-erase-shape="prompt">一句话</button>
                    </div>
                    <div id="erase-area-actions" role="group" aria-label="选区增减">
                        <button type="button" data-erase-operation="add">＋ 增加</button>
                        <button type="button" data-erase-operation="subtract">− 减少</button>
                    </div>
                </div>
                <label id="erase-prompt-field" hidden>要消除的内容<input type="text" id="erase-prompt" placeholder="例如：去掉右下角的垃圾桶"></label>
                <div id="erase-auto" class="erase-row" role="group" aria-label="自动识别类别" hidden>
                    <span>自动识别</span>
                    <div>
                        <button type="button" data-erase-category>文字</button>
                        <button type="button" data-erase-category>水印</button>
                        <button type="button" data-erase-category>商标</button>
                        <button type="button" data-erase-category>人像</button>
                        <button type="button" data-erase-category>物品</button>
                    </div>
                </div>
                <small id="erase-help" aria-live="polite"></small>
            </fieldset>
            <label id="region-brush-field" class="check-option region-brush">笔刷 <input id="region-brush" type="range" min="4" max="100" value="24"></label>
            <label id="region-eraser-field" class="check-option"><input id="region-eraser" type="checkbox"> 橡皮</label>
            <button id="region-clear" type="button">清空</button>
            <button id="region-apply" type="button" class="primary">应用</button>
            <p id="region-status" role="status"></p>
        </div>
    </dialog>
    <dialog id="text-editor" class="region-editor" aria-labelledby="text-title">
        <header><h2 id="text-title">无痕改字</h2><button id="text-cancel" type="button" class="icon" aria-label="关闭改字">${icon(close)}</button></header>
        <div id="text-stage" class="region-stage">
            <img id="text-image" alt="待改字的图片" draggable="false">
            <canvas id="text-canvas" aria-label="文字选区画布"></canvas>
        </div>
        <fieldset id="text-options" aria-label="改字设置">
            <div class="text-row">
                <div class="text-buttons" role="group" aria-label="选区模式">
                    <button type="button" data-text-mode="manual" aria-pressed="true">手动选区</button>
                    <button type="button" data-text-mode="ocr" aria-pressed="false">AI 识别改字</button>
                </div>
                <label>模型 <select id="text-model"></select></label>
            </div>
            <div id="text-manual" class="text-row">
                <div class="text-buttons" role="group" aria-label="选区工具">
                    <button type="button" data-text-shape="box" aria-pressed="true">框选</button>
                    <button type="button" data-text-shape="brush" aria-pressed="false">涂抹</button>
                </div>
                <label id="text-brush-size" hidden>笔刷 <input id="text-brush" type="range" min="4" max="80" value="24"></label>
                <small>标出旧文字和替换文字所需的空间，最多 3 处。</small>
            </div>
            <div id="text-recognized" class="text-row" hidden>
                <button id="text-scan" type="button">识别图片文字</button>
                <select id="text-lines" aria-label="识别出的文字行"></select>
                <button id="text-add-line" type="button">添加选区</button>
            </div>
            <div id="text-fields"></div>
            <details id="text-advanced">
                <summary>高级设置（选填）</summary>
                <label for="text-extra">对字体、颜色或排版的补充要求</label>
                <textarea id="text-extra" rows="2" placeholder="例如：保留描边和投影"></textarea>
            </details>
            <div class="text-row text-actions"><small>识别在本机进行，改字会发送图片到网关。</small><button id="text-apply" type="button" class="primary">开始改字</button></div>
            <p id="text-status" role="status"></p>
        </fieldset>
    </dialog>
    <dialog id="expand-editor" class="region-editor" aria-labelledby="expand-title">
        <header><h2 id="expand-title">四周扩图</h2><button id="expand-cancel" type="button" class="icon" aria-label="取消扩图" title="取消扩图">${icon(close)}</button></header>
        <div id="expand-stage" class="region-stage">
            <div id="expand-frame" class="expand-frame">
                <img id="expand-image" alt="拖动原图调整位置，也可用方向键移动" tabindex="0" draggable="false">
                <button type="button" class="expand-edge" data-edge="top" aria-label="调整画布上边" title="拖动调整上边"></button>
                <button type="button" class="expand-edge" data-edge="right" aria-label="调整画布右边" title="拖动调整右边"></button>
                <button type="button" class="expand-edge" data-edge="bottom" aria-label="调整画布下边" title="拖动调整下边"></button>
                <button type="button" class="expand-edge" data-edge="left" aria-label="调整画布左边" title="拖动调整左边"></button>
            </div>
        </div>
        <div class="region-toolbar expand-toolbar">
            <p id="expand-hint"></p>
            <label for="expand-size">画布尺寸 <span id="expand-dimensions"></span><select id="expand-size"></select></label>
            <label class="expand-scale" for="expand-zoom">原图缩放 <output id="expand-percent" for="expand-zoom"></output><input id="expand-zoom" type="range" min="1" max="100" value="80"></label>
            <div class="expand-actions">
                <button id="expand-fit" type="button">贴合原图</button>
                <button id="expand-reset" type="button">复位</button>
                <button id="expand-generate" type="button" class="primary">生成扩图</button>
            </div>
        </div>
    </dialog>
    <dialog id="adjust-editor" class="region-editor adjust-editor" aria-labelledby="adjust-title">
        <header><h2 id="adjust-title"></h2><button id="adjust-close" type="button">取消</button></header>
        <div class="region-stage adjust-stage" id="adjust-stage">
            <canvas id="adjust-preview" aria-label="调整预览"></canvas>
            <div id="resize-original-outline" aria-hidden="true" hidden></div>
        </div>
        <div class="adjust-controls">
            <div class="adjust-options" id="adjust-crop">
                <label>裁剪比例 <select id="crop-ratio"></select></label>
                <small>拖动框内移动，拖动四角改变选区。</small>
            </div>
            <div class="adjust-options" id="adjust-rotate">
                <button id="rotate-left" type="button">左转 90°</button><button id="rotate-right" type="button">右转 90°</button>
                <button id="flip-x" type="button" aria-pressed="false">水平翻转</button><button id="flip-y" type="button" aria-pressed="false">垂直翻转</button>
                <div class="adjust-angle">
                    <label for="adjust-angle">旋转角度</label>
                    <input id="adjust-angle" type="range" min="-45" max="45" step="0.1">
                    <input id="angle-value" type="number" min="-45" max="45" step="0.1" aria-label="旋转角度（度）"><span aria-hidden="true">°</span>
                </div>
                <label>旋转边缘 <select id="rotate-fit"><option value="crop">自动裁剪</option><option value="full">全图显示</option></select></label>
                <label>矫正 <select id="correction-mode"><option value="horizontal">左右</option><option value="vertical">上下</option><option value="radial">四周</option></select></label>
                <div class="adjust-angle">
                    <label for="adjust-correction">矫正强度</label>
                    <input id="adjust-correction" type="range" min="-100" max="100" step="1" value="0">
                    <input id="correction-value" type="number" min="-100" max="100" step="1" aria-label="矫正强度数值">
                </div>
            </div>
            <div class="adjust-options" id="adjust-resize">
                <label>宽度 <input type="number" id="adjust-width" min="1" step="1"> px</label>
                <label>高度 <input type="number" id="adjust-height" min="1" step="1"> px</label>
                <label class="check-option"><input type="checkbox" id="adjust-lock"> 锁定比例</label>
                <label>输出比例 <select id="resize-ratio"></select></label>
                <label>修改方式 <select id="resize-fit"><option value="stretch">拉伸</option><option value="crop">居中裁剪</option><option value="fill">纯色补边</option></select></label>
                <label id="resize-color-field" hidden>补边颜色 <input type="color" id="resize-color" value="#ffffff"></label>
            </div>
            <footer class="adjust-footer">
                <output id="adjust-dimensions"></output>
                <p id="adjust-message" role="status"></p>
                <button id="adjust-reset" type="button">重置</button>
                <button id="adjust-apply" type="button" class="primary">应用</button>
            </footer>
        </div>
    </dialog>
    <dialog id="project-browser" class="project-browser" aria-labelledby="projects-title">
        <header><h2 id="projects-title">打开项目</h2><button id="close-projects" type="button" class="icon" title="关闭项目列表" aria-label="关闭项目列表">${icon(close)}</button></header>
        <div class="project-results">
            <p id="project-message" role="status"></p>
            <ul id="project-list" aria-label="已保存的项目"></ul>
        </div>
    </dialog>
    ${memberMarkup}
</dialog>`;

async function openWorkbench(node) {
    if (active) return;
    const host = document.createElement("div");
    active = host;
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = markup;
    const style = document.createElement("link");
    style.rel = "stylesheet";
    style.href = new URL("./workbench.css", import.meta.url);
    const styled = new Promise((resolve, reject) => {
        style.onload = resolve;
        style.onerror = () => reject(new Error("图像工作台样式加载失败"));
    });
    root.prepend(style);
    document.body.append(host);
    try {
        await styled;
    } catch (error) {
        host.remove();
        active = null;
        throw error;
    }

    const $ = id => root.getElementById(id);
    const dialog = root.querySelector("dialog");
    const stage = $("preview-stage"), frame = $("preview-frame"), preview = $("preview");
    const portraitPreview = $("portrait-preview"), typographyPreview = $("typography-preview");
    const cutoutPreview = $("cutout-preview"), brushPreview = $("brush-preview");
    const stickerPreview = $("sticker-preview"), borderPreview = $("border-preview");
    const before = $("compare-before"), divider = $("compare-divider");
    const zoomOut = $("zoom-out"), zoomFit = $("zoom-fit"), zoomIn = $("zoom-in");
    let zoom = 1, panX = 0, panY = 0, panDrag;
    const graphCanvas = app.canvas;
    const wasPaused = graphCanvas.pause_rendering;
    let images = [];
    let imageRevision = 0;
    const prompts = { generate: "", edit: "" };
    const selectedModels = { generate: "", edit: "" };
    const selectedWorkflows = { generate: "", edit: "" };
    const generateSizesByWorkflow = new Map();
    let imageModels = [], modelRequest = 0, loadingModels = false, modelError = "";
    let mode = "generate", selected, comparing = false, split = 50, busy = false;
    let projectId, projectName = "", savedSignature, projectBusy = false;
    const projectBrowser = $("project-browser");
    const references = [];
    let nextReferenceNumber = 2;
    let region, expansion;
    const openRegion = regionEditor($, (applied, tool) => {
        if (tool === "grade") {
            void filter.setRegion(applied);
            return;
        }
        region = applied;
        renderControls();
    });
    function updateDraftPreview() {
        preview.hidden = !$("filter-preview").hidden || !portraitPreview.hidden || !cutoutPreview.hidden || !brushPreview.hidden || !stickerPreview.hidden || !borderPreview.hidden;
        setComparing(comparing);
    }
    function saveDraft(blob, source, label) {
        if (dialog.open && selected === source) {
            const extension = blob.type === "image/jpeg" ? "jpg" : "png";
            selectImage(appendImage(blob, `ImagesEdit-${Date.now()}-${images.length + 1}.${extension}`, label, source));
        }
    }
    const filter = filterEditor($("filter-panel"), $("filter-preview"), updateDraftPreview,
        (source, selection) => openRegion(source, "grade", selection,
            () => dialog.open && !$("filter-panel").hidden && selected === source && !busy && !projectBusy), saveDraft);
    const portrait = portraitEditor($("portrait-panel"), portraitPreview, frame, updateDraftPreview, saveDraft);
    const typography = typographyEditor($("typography-panel"), typographyPreview, preview, updateDraftPreview, saveDraft);
    const cutout = cutoutEditor($("cutout-panel"), cutoutPreview, updateDraftPreview, saveDraft, (blob, file, pick) => {
        const original = appendImage(file, file.name, "批量导入");
        const result = appendImage(blob, `${file.name.replace(/\.[^.]+$/, "")}-抠图.png`, "批量抠图", original);
        if (pick) selectImage(result);
    }, () => showPanel("background"));
    const brush = brushEditor($("brush-panel"), brushPreview, updateDraftPreview, saveDraft,
        message => openErase("brush", message), runBatchErase);
    const sticker = stickerEditor($("sticker-panel"), stickerPreview, preview, updateDraftPreview, saveDraft);
    function saveLocalDraft(blob, source, label) {
        if (!dialog.open || selected !== source || busy || projectBusy) return false;
        saveDraft(blob, source, label);
        return true;
    }
    const border = borderEditor($("border-panel"), borderPreview, preview, updateDraftPreview, saveLocalDraft);
    const idPhoto = idPhotoEditor($("id-photo-panel"), runIdPhoto);
    const openExpand = expandEditor($);
    const openAdjustment = adjustmentEditor($);
    const adjustmentButtons = root.querySelectorAll("[data-adjust]");
    const enhanceModeButtons = root.querySelectorAll("[data-enhance-mode]");
    const enhanceSceneButtons = root.querySelectorAll("[data-enhance-scene]");
    const enhanceStatus = $("enhance-status");
    let enhanceMode = "general", enhanceScene = "";

    const background = backgroundPicker($, () => { backgroundStatus(""); renderControls(); }, message => backgroundStatus(message, true), maxEditPartBytes);
    const bgSize = $("bg-size");
    bgSize.replaceChildren(...Array.from($("size").children, option => option.cloneNode(true)));
    bgSize.options[0].textContent = "原图比例";

    function backgroundStatus(message, failure = false) {
        $("bg-status").textContent = message;
        $("bg-status").classList.toggle("error", failure);
    }

    function status(message, failure = false) {
        $("status").textContent = message;
        $("status").classList.toggle("error", failure);
    }

    function currentChoice() {
        const id = selectedWorkflows[mode] || $("model").value;
        return choices(node, mode, imageModels).find(item => item.id === id);
    }

    function renderControls() {
        const editing = mode === "edit";
        const choice = currentChoice();
        const useGPT = choice?.provider === gpt;
        const editTools = choice?.provider.editTools;
        const advanced = editing && (gptImage.test(choice?.id ?? "") || editTools?.length);
        let tool = $("edit-tool").value;
        for (const option of $("edit-tool").options) option.hidden = Array.isArray(editTools) && !editTools.includes(option.value);
        if (editTools?.length && !editTools.includes(tool)) $("edit-tool").value = tool = editTools[0];
        const numberedSlots = editing && choice?.provider.referenceSlots;
        const firstSlot = tool === "markup" ? 3 : 2;
        $("reference-markup-hint").hidden = !numberedSlots || firstSlot === 2;
        for (const [index, { file, number, thumb, badge, remove }] of references.entries()) {
            const label = `图${numberedSlots ? firstSlot + index : number}`;
            thumb.alt = `${label} ${file.name}`;
            badge.textContent = label;
            remove.title = `移除 ${label} ${file.name}`;
            remove.setAttribute("aria-label", remove.title);
        }
        const draw = tool === "mask" || tool === "markup";
        const expanding = advanced && tool === "expand";
        const applied = region?.tool === tool ? region : null;
        const note = advanced && tool === "markup" ? applied?.note : "";
        $("edit-tools").hidden = !advanced;
        $("edit-tools").disabled = busy || projectBusy || !selected;
        $("region-actions").hidden = !draw;
        $("draw-region").lastChild.textContent = tool === "markup"
            ? (applied ? " 编辑标注" : " 圈画并添加文字")
            : (applied ? " 编辑蒙版" : " 绘制蒙版");
        $("remove-region").hidden = !applied;
        $("markup-summary").hidden = !note;
        $("markup-summary").textContent = $("markup-summary").title = note ?? "";
        $("prompt-label").textContent = note || expanding ? "补充要求（选填）" : editing ? "修改要求" : "提示词";
        $("prompt").placeholder = expanding ? "描述希望补画的内容，留空则自然延伸" : note ? "可补充整张图的修改要求" : editing ? "描述要修改的细节和要保留的内容" : "描述你想生成的画面";
        $("source").hidden = !editing;
        $("source-placeholder").hidden = Boolean(selected);
        $("source-number").hidden = !selected;
        $("source-name").textContent = selected?.name ?? "";
        $("source-thumb").hidden = !selected;
        if (selected) $("source-thumb").src = selected.url;
        $("gpt-options").hidden = !useGPT;
        $("workflow-size-options").hidden = editing || !choice?.provider.generateSizes;
        $("size-field").hidden = expanding;
        $("cloud").hidden = !useGPT;
        $("cloud").textContent = editing ? "云端处理 · 发送本次图片和修改要求" : "云端处理 · 发送本次提示词";
        $("run").disabled = busy || projectBusy || !choice || (editing && !selected);
        $("run-label").textContent = busy ? "处理中…" : expanding ? "预览并扩图" : editing ? "修改图片" : "生成图片";
        $("bg-fields").disabled = busy || projectBusy;
        $("bg-refresh").disabled = loadingModels;
        const bgDraft = background.draft();
        $("bg-run").disabled = busy || projectBusy || !selected || !$("bg-model").value || !bgDraft.prompt;
        $("bg-hint").textContent = !selected ? "请先导入或选择一张主体图" : !apiKey ? "请先登录会员中心" : bgDraft.reference || bgDraft.referenceUrl ? "云端处理 · 发送当前图片和背景参考图" : "云端处理 · 发送当前图片";
        for (const button of adjustmentButtons) button.disabled = !selected || busy || projectBusy;
        const adjustmentUnavailable = !selected || busy || projectBusy;
        filter.lock(busy || projectBusy);
        portrait.lock(busy || projectBusy);
        typography.lock(busy || projectBusy);
        cutout.lock(busy || projectBusy);
        brush.lock(busy || projectBusy);
        sticker.lock(busy || projectBusy);
        border.lock(busy || projectBusy);
        idPhoto.lock(busy || projectBusy);
        $("id-photo-refresh").disabled = loadingModels;
        $("erase-tool").disabled = $("enhance-tool").disabled = $("text-tool").disabled = adjustmentUnavailable;
        $("enhance-model").disabled = busy || projectBusy || !$("enhance-model").value;
        $("enhance-refresh").disabled = !apiKey || loadingModels || busy || projectBusy;
        for (const button of enhanceModeButtons) button.disabled = adjustmentUnavailable;
        for (const button of enhanceSceneButtons) button.disabled = adjustmentUnavailable;
        $("enhance-reset").disabled = adjustmentUnavailable || !enhanceScene;
        const sceneRequired = enhanceMode === "scene" && !enhanceScene;
        $("enhance-run").disabled = adjustmentUnavailable || !$("enhance-model").value || sceneRequired;
        $("enhance-run").textContent = sceneRequired ? "请先选择场景" : "开始变清晰";
        $("adjust-hint").textContent = !selected ? "请先导入或选择一张图片" : busy || projectBusy ? "正在处理，请稍候" : "";
        for (const id of ["new-project", "open-project", "save-project"]) $(id).disabled = busy || projectBusy;
        for (const button of $("versions").querySelectorAll(".version-delete")) button.disabled = busy || projectBusy;
    }

    function renderModels() {
        const available = choices(node, mode, imageModels);
        const generating = mode === "generate";
        const editModels = imageModels.filter(item => item.modes.includes("edit"));
        const gptEditModels = editModels.filter(item => gptImage.test(`api:${item.id}`));
        const gptEditUnavailable = loadingModels ? "正在读取图片模型…" : !apiKey ? "请先登录会员中心" : modelError || "没有可用的 GPT 图片编辑模型";
        for (const picker of [$("erase-model"), $("brush-erase-model"), $("enhance-model"), $("text-model"), $("bg-model"), $("id-photo-model")]) {
            const models = picker.id === "bg-model" ? editModels : gptEditModels;
            const previous = picker.value;
            const preferred = models.find(({ id }) => `api:${id}` === selectedModels.edit) ?? gptEditModels[0] ?? models[0];
            const empty = picker.id === "bg-model" && apiKey && !loadingModels && !modelError ? "没有可用的图片编辑模型" : gptEditUnavailable;
            picker.replaceChildren(...(models.length ? models.map(({ id }) => new Option(id, id)) : [new Option(empty, "")]));
            picker.value = models.some(({ id }) => id === previous) ? previous : preferred?.id ?? "";
            picker.disabled = !models.length;
        }
        const workflow = selectedWorkflows[mode];
        const family = $("model-provider");
        const local = available.filter(item => item.node);
        family.replaceChildren(new Option("gpt-images", ""), ...local.map(({ id, label }) => new Option(label, id)));
        if (workflow && !local.some(item => item.id === workflow)) {
            family.add(new Option("工作流已断开", workflow));
        }
        family.value = workflow;

        const models = available.filter(item => item.provider === gpt);
        const message = loadingModels ? "正在读取图片模型…" : modelError || (!apiKey ? "请先登录会员中心" : "");
        $("model-message").hidden = Boolean(workflow) || !message || !models.length;
        $("model-message").textContent = message;
        $("model-label").textContent = generating ? "生成模型" : "修图模型";
        $("model-label").hidden = $("model-picker").hidden = Boolean(workflow);
        $("refresh-models").disabled = loadingModels;
        $("model").disabled = !models.length;
        $("model").replaceChildren(...(models.length ? models.map(({ id, label }) => new Option(label, id)) : [new Option(message || "没有可用的图片模型或工作流", "")]));
        $("model").value = selectedModels[mode];
        if (!$("model").value && models.length) {
            $("model").value = (models.find(item => /^gpt-(?:4o-)?image(?:$|[-_.])/i.test(item.model ?? "")) ?? models[0]).id;
        }
        const sizeProvider = generating && currentChoice()?.provider;
        const sizes = sizeProvider?.generateSizes;
        if (sizes) {
            const picker = $("workflow-size");
            picker.replaceChildren(...sizes.map(([label, presets]) => {
                const group = document.createElement("optgroup");
                group.label = label;
                for (const [ratio, size] of presets) group.append(new Option(`${ratio} · ${size.replace("x", "×")}`, size));
                return group;
            }));
            const savedSize = generateSizesByWorkflow.get(workflow)
                ?? (sizeProvider.presetSizesOnly ? undefined : generateSizesByWorkflow.get(""));
            if (savedSize) {
                if (Array.from(picker.options).some(option => option.value === savedSize)) {
                    picker.value = savedSize;
                } else if (!sizeProvider.presetSizesOnly) {
                    picker.add(new Option(`项目原尺寸 · ${savedSize.replace("x", "×")}`, savedSize));
                    picker.value = savedSize;
                }
            }
        }
        renderControls();
    }

    async function loadModels() {
        const request = ++modelRequest;
        const key = apiKey;
        loadingModels = Boolean(key);
        modelError = "";
        imageModels = [];
        renderModels();
        if (!key) return;
        try {
            const { models } = await (await gatewayRequest("models", key)).json();
            if (request !== modelRequest || !dialog.open) return;
            imageModels = models;
            if (!models.length) modelError = "网关未返回可用的图片模型";
        } catch (error) {
            if (request === modelRequest) modelError = error.message;
        } finally {
            if (request === modelRequest && dialog.open) {
                loadingModels = false;
                renderModels();
            }
        }
    }

    function selectImage(entry) {
        if (entry !== selected) {
            region = expansion = null;
            zoom = 1;
            panX = panY = 0;
        }
        selected = entry;
        preview.classList.toggle("cutout-checkerboard", ["抠图", "元素提取", "批量抠图"].includes(entry?.label));
        $("empty").hidden = Boolean(entry);
        stage.hidden = $("zoom-controls").hidden = !entry;
        $("continue").disabled = !entry;
        $("download").hidden = !entry;
        $("dimensions").textContent = entry?.name ?? "未选中图片";
        if (entry) {
            if (preview.src === entry.url) updateDimensions();
            else preview.src = entry.url;
            $("download").href = entry.url;
            $("download").download = entry.name;
        } else {
            preview.removeAttribute("src");
            $("download").removeAttribute("href");
            $("source-thumb").removeAttribute("src");
        }
        filter.setSource(entry, preview);
        portrait.setSource(entry, preview);
        typography.setSource(entry);
        cutout.setSource(entry, preview);
        brush.setSource(entry, preview);
        sticker.setSource(entry);
        border.setSource(entry);
        idPhoto.setSource(entry);
        setComparing(false);
        $("versions").querySelectorAll(".version-select").forEach((button, index) => {
            button.setAttribute("aria-pressed", String(images[index] === entry));
        });
        renderControls();
    }

    function setComparing(on) {
        const showingDraft = (!brushPreview.hidden && brush.hasDraft()) || (preview.hidden && brushPreview.hidden) || !typographyPreview.hidden || !stickerPreview.hidden || !borderPreview.hidden;
        const source = showingDraft ? selected : selected?.source;
        on = comparing = on && Boolean(source);
        $("compare").disabled = !source;
        $("compare").setAttribute("aria-pressed", String(on));
        frame.classList.toggle("comparing", on);
        portrait.compareChanged(on);
        cutout.compareChanged(on);
        brush.compareChanged(on);
        sticker.compareChanged(on);
        $("before-layer").hidden = divider.hidden = !on;
        if (on) {
            split = 50;
            before.src = source.url;
        } else {
            before.removeAttribute("src");
            $("before-tag").hidden = $("after-tag").hidden = true;
        }
        layoutPreview();
    }

    function setSplit(position, width = frame.clientWidth) {
        split = Math.max(0, Math.min(100, position));
        frame.style.setProperty("--split", `${split}%`);
        divider.setAttribute("aria-valuenow", Math.round(split));
        $("before-tag").hidden = width * split / 100 < 60;
        $("after-tag").hidden = width * (100 - split) / 100 < 60;
    }

    function layoutPreview() {
        const width = stage.clientWidth, height = stage.clientHeight;
        let fittedWidth = 0, fittedHeight = 0;
        // Fit both comparison images without changing their aspect ratios.
        const activeCanvas = !borderPreview.hidden ? borderPreview : portraitPreview.hidden ? null : portraitPreview;
        const activeImage = activeCanvas ?? preview;
        for (const image of comparing ? [activeImage, before] : [activeImage]) {
            if (image !== activeCanvas && (!image.complete || !image.naturalWidth)) continue;
            const imageWidth = image === activeCanvas ? image.width : image.naturalWidth;
            const imageHeight = image === activeCanvas ? image.height : image.naturalHeight;
            const scale = Math.min(width / imageWidth, height / imageHeight);
            fittedWidth = Math.max(fittedWidth, imageWidth * scale);
            fittedHeight = Math.max(fittedHeight, imageHeight * scale);
        }
        const zoomedWidth = fittedWidth * zoom, zoomedHeight = fittedHeight * zoom;
        const visibleWidth = Math.min(width, zoomedWidth), visibleHeight = Math.min(height, zoomedHeight);
        const maxX = (zoomedWidth - visibleWidth) / 2, maxY = (zoomedHeight - visibleHeight) / 2;
        panX = Math.max(-maxX, Math.min(maxX, panX));
        panY = Math.max(-maxY, Math.min(maxY, panY));
        frame.style.width = `${visibleWidth}px`;
        frame.style.height = `${visibleHeight}px`;
        frame.style.setProperty("--preview-width", `${zoomedWidth}px`);
        frame.style.setProperty("--preview-height", `${zoomedHeight}px`);
        frame.style.setProperty("--pan-x", `${panX}px`);
        frame.style.setProperty("--pan-y", `${panY}px`);
        stage.classList.toggle("pannable", maxX > 0.5 || maxY > 0.5);
        zoomOut.disabled = !fittedWidth || zoom <= 0.5;
        zoomIn.disabled = !fittedWidth || zoom >= 4;
        zoomFit.disabled = !fittedWidth;
        zoomFit.textContent = `${zoom * 100}%`;
        zoomFit.title = `${zoom * 100}% · 点击适应画布`;
        if (comparing) setSplit(split, visibleWidth);
    }

    function setZoom(value, x = 0, y = 0) {
        const next = Math.max(0.5, Math.min(4, value));
        if (next === zoom) return;
        const ratio = next / zoom;
        panX = x + (panX - x) * ratio;
        panY = y + (panY - y) * ratio;
        zoom = next;
        layoutPreview();
    }

    function removeImage(entry, tile) {
        if (busy || projectBusy) return;
        const children = images.filter(image => image.source === entry);
        const note = children.length ? "\n以它为原图的修图结果会保留，但无法再与它对比。" : "";
        if (!window.confirm(`确定删除图片版本「${entry.name}」？${note}`)) return;
        const index = images.indexOf(entry);
        const lostSource = selected?.source === entry;
        for (const image of children) image.source = null;
        images.splice(index, 1);
        imageRevision++;
        tile.remove();
        $("count").textContent = images.length;
        const next = Math.min(index, images.length - 1);
        if (selected === entry) selectImage(images[next]);
        else if (lostSource) setComparing(false);
        URL.revokeObjectURL(entry.url);
        ($("versions").children[next]?.firstElementChild ?? root.querySelector("[data-import]")).focus();
    }

    function appendImage(blob, name, label, source = null) {
        const entry = { blob, name, label, source, url: URL.createObjectURL(blob) };
        const tile = document.createElement("div");
        const pick = document.createElement("button");
        const remove = document.createElement("button");
        const thumb = document.createElement("img");
        const caption = document.createElement("span");
        tile.className = "version";
        pick.type = remove.type = "button";
        pick.className = "version-select";
        pick.title = name;
        pick.setAttribute("aria-label", name);
        pick.setAttribute("aria-pressed", "false");
        pick.onclick = () => selectImage(entry);
        remove.className = "version-delete";
        remove.title = `删除版本 ${name}`;
        remove.setAttribute("aria-label", remove.title);
        remove.innerHTML = icon(trash, 14);
        remove.onclick = () => removeImage(entry, tile);
        thumb.alt = "";
        thumb.src = entry.url;
        caption.textContent = label;
        pick.append(thumb, caption);
        tile.append(pick, remove);
        $("versions").append(tile);
        images.push(entry);
        imageRevision++;
        $("count").textContent = images.length;
        return entry;
    }

    function showPanel(panel) {
        $("form").hidden = panel !== "form";
        for (const name of ["adjust", "background", "filter", "portrait", "typography", "cutout", "brush", "sticker", "border", "id-photo"]) {
            $(name + "-panel").hidden = panel !== name;
            $(name).setAttribute("aria-pressed", String(panel === name));
        }
        filter.show(panel === "filter", selected, preview);
        portrait.show(panel === "portrait", selected, preview);
        typography.show(panel === "typography", selected);
        void cutout.show(panel === "cutout", selected, preview);
        brush.show(panel === "brush", selected, preview);
        sticker.show(panel === "sticker", selected);
        border.show(panel === "border", selected);
        for (const button of root.querySelectorAll("[data-mode]")) button.setAttribute("aria-pressed", String(panel === "form" && button.dataset.mode === mode));
    }

    function setMode(next) {
        prompts[mode] = $("prompt").value;
        mode = next;
        showPanel("form");
        const editing = mode === "edit";
        $("mode-title").textContent = editing ? "AI 修图" : "AI 生图";
        $("prompt").value = prompts[mode];
        renderModels();
    }

    async function importImage(file) {
        if (!file || projectBusy) return;
        if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > maxImageBytes) {
            status("请选择不超过 25 MB 的 PNG、JPEG 或 WebP 图片", true);
            return;
        }
        const target = images;
        try {
            const bitmap = await createImageBitmap(file);
            bitmap.close();
        } catch {
            status("无法打开这张图片", true);
            return;
        }
        if (!dialog.open || images !== target) return;
        selectImage(appendImage(file, file.name, "导入"));
        if (!$("form").hidden) setMode("edit");
        if (!busy) status("");
    }

    for (const button of root.querySelectorAll("[data-import]")) button.onclick = () => $("file").click();
    for (const button of root.querySelectorAll("[data-mode]")) button.onclick = () => setMode(button.dataset.mode);
    $("adjust").onclick = () => showPanel("adjust");
    $("filter").onclick = () => showPanel("filter");
    $("portrait").onclick = () => showPanel("portrait");
    $("typography").onclick = () => showPanel("typography");
    $("cutout").onclick = () => showPanel("cutout");
    $("brush").onclick = () => showPanel("brush");
    $("sticker").onclick = () => showPanel("sticker");
    $("border").onclick = () => showPanel("border");
    $("id-photo").onclick = () => showPanel("id-photo");
    $("background").onclick = $("background-tool").onclick = () => showPanel("background");
    for (const button of adjustmentButtons) button.onclick = async () => {
        const source = selected;
        const stillSelected = () => dialog.open && !$("adjust-panel").hidden && selected === source && !busy && !projectBusy;
        const label = button.firstChild.textContent.trim();
        if (!source || !stillSelected()) return;
        try {
            await openAdjustment(source.blob, button.dataset.adjust, label, stillSelected, blob => {
                selectImage(appendImage(blob, `ImagesEdit-${Date.now()}-${images.length + 1}.png`, label, source));
                $("adjust-hint").textContent = `已应用${label}`;
            });
        } catch {
            $("adjust-hint").textContent = "无法打开当前图片进行调整";
        }
    };
    function eraseImages(image, model, { drawing, target }, onStatus) {
        const subject = drawing
            ? "只清除第1张图中半透明红色选区标出的内容，并去掉红色标记。输出与原图边界对齐的完整图片"
            : target;
        const prompt = `${subject}。根据周围内容自然补全，保持其他区域、构图、光线和原图比例。`;
        return gpt.run({
            mode: "edit", model, prompt, image, size: "auto", quality: $("quality").value, onStatus,
            edit: drawing ? { tool: "erase", drawing, references: [] } : undefined,
        });
    }

    async function openErase(panel, message) {
        const source = selected;
        const stillSelected = () => dialog.open && !$(panel + "-panel").hidden && selected === source && !busy && !projectBusy;
        if (!source || !stillSelected()) return;
        try {
            await openRegion(source, "erase", null, stillSelected, async (selection, onStatus) => {
                const model = $("erase-model").value;
                if (!apiKey) throw new Error("请先登录会员中心");
                if (!model) throw new Error("没有可用的 GPT 图片编辑模型，请在 AI 修图中刷新模型列表");
                if (!stillSelected()) throw new Error("当前图片已切换，请重新打开消除笔");
                busy = true;
                renderControls();
                try {
                    const results = await eraseImages(source.blob, model, selection, onStatus);
                    const { drawing } = selection;
                    const outputs = drawing ? await Promise.all(results.map(result => applyRegionResult(source.blob, drawing, result))) : results;
                    const first = appendResults(outputs, "消除笔", source);
                    if (selected === source) selectImage(first);
                } finally {
                    busy = false;
                    renderControls();
                }
                message("已生成消除笔版本");
            });
        } catch {
            message("无法打开当前图片的消除笔", true);
        }
    }
    $("erase-tool").onclick = () => openErase("adjust", message => { $("adjust-hint").textContent = message; });

    async function runBatchErase(files, categories, model, onStatus) {
        if (!apiKey) throw new Error("请先登录会员中心");
        if (busy || projectBusy) throw new Error("正在处理，请稍候");
        const initial = selected, keepSelection = brush.hasDraft(), remaining = [];
        const target = `识别并消除图片中的以下内容：${categories.join("、")}，只处理这些类别`;
        let first, failure;
        busy = true;
        renderControls();
        try {
            for (const [index, file] of files.entries()) {
                const progress = `第 ${index + 1}/${files.length} 张 · ${file.name}`;
                try {
                    const bitmap = await createImageBitmap(file);
                    bitmap.close();
                    const results = await eraseImages(file, model, { target }, text => onStatus(`${progress} · ${text}`));
                    const original = appendImage(file, file.name, "批量导入");
                    const result = appendResults(results, "批量消除", original);
                    first ??= result;
                } catch (error) {
                    remaining.push(file);
                    failure ??= `${file.name} · ${error.message}`;
                    if (error instanceof GatewayRequestError && [401, 403, 429].includes(error.status)) {
                        remaining.push(...files.slice(index + 1));
                        break;
                    }
                }
            }
            if (first && selected === initial && !keepSelection) selectImage(first);
            return { remaining, text: failure ? `成功 ${files.length - remaining.length} 张，待处理 ${remaining.length} 张。${failure}` : `已处理 ${files.length} 张图片。` };
        } finally {
            busy = false;
            renderControls();
        }
    }
    const openTextEditor = textEditor($, async image => {
        const response = await api.fetchApi("/images-edit/ocr", { method: "POST", body: image, timeoutMs: 45_000 });
        if (!response.ok) {
            const detail = await response.json().catch(() => null);
            throw new Error(detail?.error ?? "无法调用本机文字识别。启动新版 ComfyUI 后可重试。");
        }
        return (await response.json()).lines;
    }, async ({ source, guide, drawing, replacements, note }, onStatus) => {
        const model = $("text-model").value;
        if (!apiKey) throw new Error("请先登录会员中心");
        if (!model) throw new Error("没有可用的 GPT 图片编辑模型，请在 AI 修图中刷新模型列表。");
        if (selected !== source || busy || projectBusy) throw new Error("当前图片已切换，请重新打开改字面板。");
        const instructions = replacements.map((text, index) => `选区 ${index + 1} 替换为 ${JSON.stringify(text)}`);
        const prompt = [
            "编辑第 1 张原图。参照第 2 张图的编号和红色覆盖定位需要替换的文字。按以下内容逐字替换，移除选区内原有文字，不保留红色覆盖和编号。",
            ...instructions,
            "尽量沿用原字的字体、字号、颜色、字距、基线、描边与阴影，匹配原有透视和背景。输出与原图边界对齐的完整图片，保留选区外的画面。",
            note && `补充要求：${note}`,
        ].filter(Boolean).join("\n");
        busy = true;
        renderControls();
        try {
            const results = await gpt.run({
                mode: "edit", model, image: source.blob, prompt, size: "auto", quality: $("quality").value, onStatus,
                edit: { tool: "prompt", references: [{ file: guide, number: 2 }] },
            });
            onStatus("正在回填文字选区…");
            const outputs = await Promise.all(results.map(result => applyRegionResult(source.blob, drawing, result)));
            const first = appendResults(outputs, "无痕改字", source);
            if (selected === source) selectImage(first);
        } finally {
            busy = false;
            renderControls();
        }
        $("adjust-hint").textContent = "已生成改字版本，可对比原图";
    });
    $("text-tool").onclick = () => {
        const source = selected;
        const stillSelected = () => dialog.open && !$("adjust-panel").hidden && selected === source && !busy && !projectBusy;
        if (source && stillSelected()) void openTextEditor(source, stillSelected).catch(() => {
            $("adjust-hint").textContent = "无法打开当前图片的改字面板";
        });
    };
    $("enhance-tool").onclick = () => {
        const panel = $("enhance-options");
        panel.hidden = !panel.hidden;
        $("enhance-tool").setAttribute("aria-expanded", String(!panel.hidden));
    };
    function setEnhanceScene(mode, scene) {
        enhanceMode = mode;
        enhanceScene = scene;
        $("enhance-scene-options").hidden = mode !== "scene";
        for (const button of enhanceModeButtons) button.setAttribute("aria-pressed", String(button.dataset.enhanceMode === mode));
        for (const button of enhanceSceneButtons) button.setAttribute("aria-pressed", String(button.dataset.enhanceScene === scene));
        enhanceStatus.textContent = "";
        enhanceStatus.classList.remove("error");
        renderControls();
    }
    for (const button of enhanceModeButtons) button.onclick = () => setEnhanceScene(button.dataset.enhanceMode, enhanceScene);
    for (const button of enhanceSceneButtons) button.onclick = () => setEnhanceScene("scene", button.dataset.enhanceScene);
    $("enhance-reset").onclick = () => setEnhanceScene("scene", "");
    $("enhance-refresh").onclick = loadModels;
    $("enhance-run").onclick = async () => {
        const source = selected;
        const model = $("enhance-model").value;
        const scene = enhanceMode === "scene" ? enhanceScenes[enhanceScene] : null;
        if (!source || !model || !apiKey || busy || projectBusy || (enhanceMode === "scene" && !scene)) return;
        enhanceStatus.classList.remove("error");
        enhanceStatus.textContent = "正在处理…";
        busy = true;
        renderControls();
        try {
            const results = await gpt.run({
                mode: "edit", model, image: source.blob, size: "auto", quality: $("quality").value,
                prompt: `提升整张原图的清晰度。${scene?.prompt ?? "减轻模糊、噪点和压缩痕迹，自然恢复原有纹理和边缘。"}保留人物身份、五官、文字、物体、色彩与光线，沿用原图构图和宽高比。避免过度锐化或添加细节。`,
                onStatus: message => { enhanceStatus.textContent = message; },
            });
            const first = appendResults(results, scene ? `AI 变清晰 · ${scene.label}` : "AI 变清晰", source);
            if (selected === source) selectImage(first);
            enhanceStatus.textContent = "已生成清晰版，可对比原图";
        } catch (error) {
            enhanceStatus.textContent = error.message;
            enhanceStatus.classList.add("error");
        } finally {
            busy = false;
            renderControls();
        }
    };
    $("id-photo-refresh").onclick = $("bg-refresh").onclick = () => apiKey ? void loadModels() : openMembership();

    async function runIdPhoto(source, { model, prompt, size, output }, message) {
        if (busy || projectBusy || selected !== source) return;
        busy = true;
        renderControls();
        const progress = (text, error = false) => {
            message(text, error);
            status(text, error);
        };
        try {
            const [photo] = await gpt.run({ mode: "edit", model, prompt, image: source.blob, size, quality: "auto", onStatus: progress });
            if (!photo) throw new Error("网关没有返回证件照");
            progress("正在导出证件照");
            const blob = await exportIdPhoto(photo, output);
            const result = appendResults([blob], "证件照", source);
            if (selected === source) selectImage(result);
            progress("已保存证件照版本，可下载或继续修改");
        } catch (error) {
            progress(error.message, true);
        } finally {
            busy = false;
            renderControls();
        }
    }
    $("bg-run").onclick = async () => {
        const source = selected, model = $("bg-model").value;
        const { prompt, reference, referenceUrl, preset } = background.draft();
        if (!source || !model || !apiKey || !prompt || busy || projectBusy) return;
        busy = true;
        renderControls();
        backgroundStatus("正在准备图片…");
        try {
            let size = bgSize.value;
            let framing = "按所选画布尺寸调整背景构图，完整保留主体。";
            if (size === "auto") {
                const bitmap = await createImageBitmap(source.blob);
                const { width, height } = bitmap;
                bitmap.close();
                const originalSize = `${width}x${height}`;
                if (Array.from(bgSize.options).some(option => option.value === originalSize)) size = originalSize;
                framing = `沿用图1的原图比例（${width} × ${height}），保持主体大小和构图。`;
            }
            let backgroundReference = reference;
            if (referenceUrl) {
                try {
                    const response = await fetch(referenceUrl);
                    if (!response.ok) throw new Error();
                    backgroundReference = new File([await response.blob()], "background.jpg", { type: "image/jpeg" });
                } catch {
                    throw new Error("无法读取这个风格的背景参考图，请重试或选择其他风格");
                }
            }
            const results = await gpt.run({
                mode: "edit", model, image: source.blob, size, quality: $("quality").value,
                prompt: `仅替换图1的背景。保留前景主体的身份、姿态、五官、轮廓、纹理、文字和标识，使边缘、光向和接触阴影自然衔接。${framing}
背景要求：${prompt}`,
                edit: backgroundReference ? { tool: "prompt", references: [{ file: backgroundReference, number: 2 }] } : undefined,
                onStatus: backgroundStatus,
            });
            const first = appendResults(results, "AI 换背景", source);
            if (selected === source) selectImage(first);
            background.used(preset);
            backgroundStatus("已生成换背景版本，可与原图对比");
        } catch (error) {
            backgroundStatus(error.message, true);
        } finally {
            busy = false;
            renderControls();
        }
    };
    $("file").onchange = () => {
        void importImage($("file").files[0]);
        $("file").value = "";
    };
    $("canvas").ondragover = event => { event.preventDefault(); $("canvas").classList.add("drag"); };
    $("canvas").ondragleave = () => $("canvas").classList.remove("drag");
    $("canvas").ondrop = event => {
        event.preventDefault();
        $("canvas").classList.remove("drag");
        void importImage(event.dataTransfer.files[0]);
    };
    function updateDimensions() {
        if (preview.complete && preview.naturalWidth && selected?.url === preview.src) {
            $("dimensions").textContent = `${selected.name} · ${preview.naturalWidth} × ${preview.naturalHeight}`;
        }
    }
    preview.onload = () => {
        updateDimensions();
        layoutPreview();
        filter.setSource(selected, preview);
        portrait.setSource(selected, preview);
        typography.setSource(selected);
        cutout.setSource(selected, preview);
        brush.setSource(selected, preview);
        sticker.setSource(selected);
        border.setSource(selected);
    };
    preview.onerror = () => {
        portrait.setSource(selected, preview);
        typography.setSource(selected);
        cutout.setSource(selected, preview);
        brush.setSource(selected, preview);
        sticker.setSource(selected);
        border.setSource(selected);
    };
    before.onload = layoutPreview;
    const stageResize = new ResizeObserver(layoutPreview);
    stageResize.observe(stage);
    zoomOut.onclick = () => setZoom(zoom - 0.25);
    zoomIn.onclick = () => setZoom(zoom + 0.25);
    zoomFit.onclick = () => setZoom(1);
    stage.addEventListener("wheel", event => {
        if (zoomFit.disabled || !event.deltaY || event.ctrlKey || event.metaKey) return;
        event.preventDefault();
        const { left, top, width, height } = stage.getBoundingClientRect();
        setZoom(zoom - Math.sign(event.deltaY) * 0.25, event.clientX - left - width / 2, event.clientY - top - height / 2);
    }, { passive: false });
    stage.onpointerdown = event => {
        if (!event.isPrimary || event.button !== 0 || panDrag || divider.contains(event.target) || !stage.classList.contains("pannable")) return;
        stage.setPointerCapture(event.pointerId);
        panDrag = { id: event.pointerId, x: event.clientX, y: event.clientY };
        stage.classList.add("panning");
    };
    stage.onpointermove = event => {
        if (panDrag?.id !== event.pointerId) return;
        panX += event.clientX - panDrag.x;
        panY += event.clientY - panDrag.y;
        panDrag.x = event.clientX;
        panDrag.y = event.clientY;
        layoutPreview();
    };
    stage.onlostpointercapture = event => {
        if (panDrag?.id !== event.pointerId) return;
        panDrag = null;
        stage.classList.remove("panning");
    };
    divider.onpointerdown = event => {
        if (!event.isPrimary || event.button !== 0) return;
        divider.setPointerCapture(event.pointerId);
    };
    divider.onpointermove = event => {
        if (!divider.hasPointerCapture(event.pointerId)) return;
        const { left, width } = frame.getBoundingClientRect();
        if (width) setSplit((event.clientX - left) * 100 / width, width);
    };
    divider.onkeydown = event => {
        const positions = { ArrowLeft: split - 2, ArrowRight: split + 2, ArrowDown: split - 2, ArrowUp: split + 2, Home: 0, End: 100 };
        if (!Object.hasOwn(positions, event.key)) return;
        event.preventDefault();
        setSplit(positions[event.key]);
    };
    $("continue").onclick = () => { setMode("edit"); $("prompt").focus(); };
    $("compare").onclick = () => {
        setComparing(!comparing);
        if (comparing) divider.focus({ preventScroll: true });
    };
    $("model-provider").onchange = () => {
        selectedWorkflows[mode] = $("model-provider").value;
        renderModels();
    };
    $("model").onchange = () => { selectedModels[mode] = $("model").value; renderControls(); };
    $("workflow-size").onchange = () => { generateSizesByWorkflow.set(selectedWorkflows.generate, $("workflow-size").value); };
    $("edit-tool").onchange = renderControls;
    $("draw-region").onclick = () => {
        const source = selected, tool = $("edit-tool").value;
        void openRegion(source, tool, region?.tool === tool ? region : null,
            () => dialog.open && selected === source && mode === "edit" && $("edit-tool").value === tool && !busy && !projectBusy
        ).catch(() => status("无法在当前图片上绘制", true));
    };
    $("remove-region").onclick = () => { region = null; renderControls(); };
    $("add-references").onclick = () => $("reference-files").click();
    $("reference-files").onchange = () => {
        const slots = currentChoice()?.provider.referenceSlots;
        const limit = slots ? slots - Number($("edit-tool").value === "markup") : maxEditImages - 1;
        for (const file of $("reference-files").files) {
            if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > maxEditPartBytes) {
                status("参考图须为不超过 20 MB 的 PNG、JPEG 或 WebP", true);
                continue;
            }
            if (references.length >= limit) { status(`当前修改方式最多可添加 ${limit} 张参考图`, true); break; }
            const url = URL.createObjectURL(file);
            const number = nextReferenceNumber++;
            const item = document.createElement("li");
            item.title = file.name;
            const thumb = document.createElement("img");
            thumb.src = url;
            const badge = document.createElement("span");
            badge.className = "reference-number";
            badge.setAttribute("aria-hidden", "true");
            const remove = document.createElement("button");
            remove.type = "button";
            remove.className = "icon";
            remove.innerHTML = icon(close, 14);
            const entry = { file, url, number, thumb, badge, remove };
            remove.onclick = () => {
                URL.revokeObjectURL(url);
                references.splice(references.indexOf(entry), 1);
                item.remove();
                $("reference-list").hidden = !references.length;
                renderControls();
            };
            item.append(thumb, badge, remove);
            $("reference-list").append(item);
            references.push(entry);
        }
        $("reference-list").hidden = !references.length;
        $("reference-files").value = "";
        renderControls();
    };
    $("refresh-models").onclick = () => apiKey ? void loadModels() : openMembership();

    function projectState() {
        return {
            mode, prompts: { ...prompts, [mode]: $("prompt").value }, models: { ...selectedModels },
            generateWorkflow: selectedWorkflows.generate, editWorkflow: selectedWorkflows.edit,
            generateSizes: Object.fromEntries(generateSizesByWorkflow),
            size: $("size").value, quality: $("quality").value, idPhoto: idPhoto.state(), selected: images.indexOf(selected),
        };
    }

    const signature = (state = projectState()) => JSON.stringify([imageRevision, state]);
    const hasEditorDraft = () => images.some(entry => sticker.hasDraft(entry) || border.hasDraft(entry));
    const canDiscard = () => (!hasEditorDraft() && signature() === savedSignature) || window.confirm("当前项目有未保存的修改，确定放弃吗？");

    function activateProject(project) {
        background.reset();
        backgroundStatus("");
        bgSize.value = "auto";
        for (const entry of images) URL.revokeObjectURL(entry.url);
        for (const entry of references.splice(0)) URL.revokeObjectURL(entry.url);
        nextReferenceNumber = 2;
        $("reference-list").replaceChildren();
        $("reference-list").hidden = true;
        $("edit-tool").value = "prompt";
        $("transparent").checked = false;
        images = [];
        $("versions").replaceChildren();
        $("count").textContent = "0";
        projectId = project?.id;
        projectName = project?.name ?? "";
        $("project-name").textContent = projectName || "未命名项目";
        $("project-name").title = projectName;
        const state = project?.state;
        mode = state?.mode ?? "generate";
        Object.assign(prompts, state?.prompts ?? { generate: "", edit: "" });
        selectedModels.generate = state?.models?.generate ?? "";
        const editModel = state?.models?.edit ?? "";
        const legacyEditWorkflow = editModel.startsWith("node:") ? editModel : "";
        selectedModels.edit = legacyEditWorkflow ? "" : editModel;
        $("prompt").value = prompts[mode];
        $("size").value = state?.size ?? "auto";
        $("quality").value = state?.quality ?? "auto";
        selectedWorkflows.generate = state?.generateWorkflow ?? "";
        selectedWorkflows.edit = state?.editWorkflow ?? legacyEditWorkflow;
        const legacySize = state?.generateSize ?? `${state?.generateWidth}x${state?.generateHeight}`;
        generateSizesByWorkflow.clear();
        for (const [workflow, size] of Object.entries(state?.generateSizes ?? { [selectedWorkflows.generate]: legacySize })) {
            const [width, height] = String(size).split("x").map(Number);
            if ([width, height].every(side => side >= 32 && side <= 16384 && side % 32 === 0)) {
                generateSizesByWorkflow.set(workflow, `${width}x${height}`);
            }
        }
        for (const { blob, name, label, source } of project?.images ?? []) {
            appendImage(blob, name, label, images[source] ?? null);
        }
        selectImage(images[state?.selected]);
        setMode(mode);
        idPhoto.restore(state?.idPhoto);
        savedSignature = signature();
        status("");
    }

    async function projectAction(action, failure) {
        if (busy || projectBusy) return;
        projectBusy = true;
        $("project-list").inert = true;
        $("close-projects").disabled = true;
        renderControls();
        try {
            await action();
        } catch {
            if (projectBrowser.open) $("project-message").textContent = failure;
            else status(failure, true);
        } finally {
            projectBusy = false;
            $("project-list").inert = false;
            $("close-projects").disabled = false;
            renderControls();
        }
    }

    async function renderProjects() {
        const projects = await listProjects();
        projects.sort((a, b) => b.updated - a.updated);
        const list = $("project-list");
        list.replaceChildren();
        $("project-message").textContent = projects.length ? "" : "暂无已保存的项目";
        for (const { id, name, updated, count } of projects) {
            const row = document.createElement("li");
            const details = document.createElement("div");
            const title = document.createElement("strong");
            const meta = document.createElement("small");
            title.textContent = name;
            meta.textContent = `${count} 张图片 · ${new Date(updated).toLocaleString()}`;
            details.append(title, meta);
            const open = document.createElement("button");
            open.textContent = "打开";
            open.setAttribute("aria-label", `打开 ${name}`);
            open.onclick = () => {
                if (!canDiscard()) return;
                void projectAction(async () => {
                    const project = await readProject(id);
                    if (!project) throw new Error("项目不存在");
                    activateProject(project);
                    projectBrowser.close();
                }, "无法打开项目，请关闭后重新查看项目列表");
            };
            const remove = document.createElement("button");
            remove.textContent = "删除";
            remove.className = "project-delete";
            remove.setAttribute("aria-label", `删除 ${name}`);
            remove.onclick = () => {
                const note = projectId === id ? "当前画布会保留，再次保存将另建项目。" : "删除后无法恢复。";
                if (!window.confirm(`确定删除「${name}」？${note}`)) return;
                void projectAction(async () => {
                    await deleteProject(id);
                    if (projectId === id) {
                        projectId = undefined;
                        savedSignature = undefined;
                        $("project-name").textContent = `${projectName}（未保存）`;
                    }
                    await renderProjects();
                }, "无法删除项目或刷新列表，请重新打开项目列表确认");
            };
            row.append(details, open, remove);
            list.append(row);
        }
    }

    $("new-project").onclick = () => { if (canDiscard()) activateProject(); };
    $("open-project").onclick = () => {
        $("project-list").replaceChildren();
        $("project-message").textContent = "正在读取项目…";
        projectBrowser.showModal();
        void projectAction(renderProjects, "无法读取项目，请检查浏览器是否允许本地存储");
    };
    $("close-projects").onclick = () => projectBrowser.close();
    projectBrowser.oncancel = event => { if (projectBusy) event.preventDefault(); };
    $("save-project").onclick = () => {
        const name = projectId ? projectName : window.prompt("项目名称", projectName || "未命名项目")?.trim();
        if (!name) return;
        void projectAction(async () => {
            const id = projectId ?? crypto.getRandomValues(new Uint32Array(4)).join("-");
            const state = projectState();
            const snapshot = signature(state);
            const entries = images.map(({ blob, name, label, source }) => ({ blob, name, label, source: images.indexOf(source) }));
            await writeProject({ id, name, state, updated: Date.now(), images: entries });
            projectId = id;
            projectName = name;
            savedSignature = snapshot;
            $("project-name").textContent = name;
            $("project-name").title = name;
            status(hasEditorDraft() ? "项目已保存。贴纸或边框草稿需应用为图片版本后才能保存。" : "项目已保存");
        }, "无法保存项目，请检查浏览器存储空间和权限");
    };

    function appendResults(results, label, source) {
        if (!results?.length) throw new Error("没有返回图片");
        const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
        if (results.some(blob => !Object.hasOwn(extensions, blob.type))) throw new Error("返回了不支持的图片格式");
        const entries = results.map(blob => appendImage(blob, `ImagesEdit-${Date.now()}-${images.length + 1}.${extensions[blob.type]}`, label, source));
        return entries[0];
    }

    $("form").onsubmit = async event => {
        event.preventDefault();
        if (busy || projectBusy) return;
        let prompt = $("prompt").value.trim();
        const initial = selected;
        const source = mode === "edit" ? selected : null;
        if (mode === "edit" && !source) return;
        const choice = currentChoice();
        if (!choice) { status("工作流已断开，请重新选择", true); setMode(mode); return; }
        let edit, size = $("size").value;
        if (mode === "generate" && choice.provider.generateSizes) size = $("workflow-size").value;
        if (source && (gptImage.test(choice.id) || choice.provider.editTools?.length)) {
            const tool = $("edit-tool").value;
            const applied = region?.tool === tool ? region : null;
            const drawing = applied?.drawing;
            if ((tool === "mask" || tool === "markup") && !drawing) { status("请先绘制蒙版或标注", true); return; }
            const transparent = $("transparent").checked;
            edit = { tool, drawing, note: applied?.note, transparent, references: references.map(({ file, number }) => ({ file, number })) };
            if (tool === "expand") {
                const stillSelected = () => dialog.open && selected === source && mode === "edit"
                    && $("edit-tool").value === tool && currentChoice()?.id === choice.id && !busy && !projectBusy;
                const draft = await openExpand(source, size, expansion, stillSelected)
                    .catch(() => status("无法打开扩图预览", true));
                if (!draft || !stillSelected()) return;
                expansion = draft;
                edit.placement = draft.placement;
                if (!prompt) prompt = "自然延伸当前画面。";
                if (draft.size === "custom") {
                    size = "auto";
                    const { width, height } = draft.placement;
                    prompt += `\n成图沿用 ${width} × ${height} 的画布比例和原图位置。`;
                } else {
                    $("size").value = size = draft.size;
                }
            }
            if (!prompt && transparent && tool === "prompt") prompt = "保留原图主体，移除背景并输出透明底。";
        }
        if (!prompt && !edit?.note) {
            status(edit?.tool === "markup" ? "请填写标注文字或修改要求" : "请输入提示词", true);
            return;
        }
        busy = true;
        renderControls();
        status("正在处理");
        try {
            const results = await choice.provider.run({
                node: choice.node, mode, model: choice.model, prompt, image: source?.blob ?? null,
                size, quality: $("quality").value, onStatus: status,
                ...(edit ? { edit } : {}),
            });
            const first = appendResults(results, choice.label, source);
            if (selected === initial) selectImage(first);
            const jpeg = edit?.transparent && results.some(blob => blob.type === "image/jpeg");
            status(jpeg ? "已返回图片，但网关返回了不含透明通道的 JPEG" : `已返回 ${results.length} 张图片`, jpeg);
        } catch (error) {
            status(error.message, true);
        } finally {
            busy = false;
            renderControls();
        }
    };

    function exit() {
        if (busy || projectBusy) { status("正在处理，请稍候", true); return; }
        if (!canDiscard()) return;
        dialog.close();
    }
    function beforeUnload(event) {
        if (!busy && !projectBusy && !hasEditorDraft() && signature() === savedSignature) return;
        event.preventDefault();
        event.returnValue = true;
    }
    $("exit").onclick = exit;
    dialog.oncancel = event => {
        if (event.target !== dialog) return;
        event.preventDefault();
        exit();
    };
    dialog.addEventListener("keydown", event => { if (event.key !== "Escape") event.stopPropagation(); });
    dialog.onclose = () => {
        window.removeEventListener("beforeunload", beforeUnload);
        membership.dispose();
        apiKey = "";
        stageResize.disconnect();
        filter.show(false);
        portrait.show(false);
        typography.show(false);
        void cutout.show(false);
        brush.show(false);
        sticker.dispose();
        border.show(false);
        background.clearReference();
        for (const image of images) URL.revokeObjectURL(image.url);
        for (const entry of references) URL.revokeObjectURL(entry.url);
        host.remove();
        active = null;
        graphCanvas.pause_rendering = wasPaused;
        graphCanvas.setDirty(true, true);
    };
    setMode(mode);
    savedSignature = signature();
    window.addEventListener("beforeunload", beforeUnload);
    graphCanvas.pause_rendering = true;
    dialog.showModal();
    const main = root.querySelector("main");
    const headerButtons = root.querySelectorAll(":scope > header button:not(#member-entry):not(#exit)");
    let memberAuthenticated = false;

    const setMemberAuthenticated = authenticated => {
        memberAuthenticated = authenticated;
        main.inert = !authenticated;
        for (const button of headerButtons) button.disabled = !authenticated;
        renderControls();
    };
    setMemberAuthenticated(false);
    const setMemberKey = key => {
        const next = keyPattern.test(key || "") ? key : "";
        apiKey = next;
        try {
            if (next) sessionStorage.setItem(keyStorage, next);
            else sessionStorage.removeItem(keyStorage);
        } catch {
            // The current page still uses the in-memory key when session storage is unavailable.
        }
        renderControls();
        if (apiKey) void loadModels();
        else {
            imageModels = [];
            renderModels();
        }
    };
    const membership = mountMemberCenter($, setMemberKey, setMemberAuthenticated);
    const openMembership = () => membership.open();
    if (!memberAuthenticated) void membership.restore();
}

app.registerExtension({
    name: "ImagesEdit.Console",
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name !== "ImagesEditConsole") return;
        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function (...args) {
            const result = created?.apply(this, args);
            const widget = this.addWidget("button", "打开图像工作台", null, () => openWorkbench(this).catch(error => {
                app.extensionManager.toast.add({ severity: "error", summary: "图像工作台打开失败", detail: error.message });
            }));
            widget.options.serialize = false;
            return result;
        };
    },
});

