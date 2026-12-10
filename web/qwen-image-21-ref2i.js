import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { prepareEdit } from "./edit-tools.js";
import { registerImageWorkflow } from "./workflow-registry.js";

const workflowUrl = new URL("./workflows/qwen_image_2_1_ref2i.json", import.meta.url);
const imageNodes = [487, 490, 491, 492, 493, 494, 495, 496, 497, 498];
const referenceSlots = imageNodes.length - 1;
const generateResolutions = new Map();
const generateSizes = [4, 2, 1].map(megapixels => {
    const presets = [
        "9:16 (Portrait Widescreen)", "1:1 (Square)", "4:3 (Standard)", "3:4 (Portrait Standard)",
        "3:2 (Photo)", "2:3 (Portrait Photo)", "16:9 (Widescreen)", "21:9 (Ultrawide)",
    ].map(aspect_ratio => {
        const ratio = aspect_ratio.split(" ")[0];
        const [w, h] = ratio.split(":").map(Number);
        const scale = Math.sqrt(megapixels * 1024 * 1024 / (w * h));
        // Align the advertised size with Qwen's latent and patch sizes.
        const multiple = 32;
        const size = `${Math.round(w * scale / multiple) * multiple}x${Math.round(h * scale / multiple) * multiple}`;
        generateResolutions.set(size, { aspect_ratio, megapixels, multiple });
        return [ratio, size];
    });
    return [`约 ${megapixels} MP`, presets];
});

function settingsFor(node) {
    return Object.fromEntries((node.widgets ?? []).map(widget => [widget.name, widget.value]));
}

function uploadName(file, index) {
    const extension = file.type === "image/jpeg" ? "jpg" : file.type === "image/webp" ? "webp" : "png";
    return `images-edit-qwen21-${index}.${extension}`;
}

async function uploadImage(file, index) {
    const form = new FormData();
    form.append("image", file, uploadName(file, index));
    form.append("type", "temp");
    form.append("subfolder", "images-edit-qwen21");
    const response = await api.fetchApi("/upload/image", { method: "POST", body: form });
    if (!response.ok) throw new Error("无法将 Qwen Image 2.1 修图素材交给本地 ComfyUI。");
    return response.json();
}

async function uploadMask(original, mask) {
    const form = new FormData();
    form.append("image", mask, "images-edit-qwen21-mask.png");
    form.append("type", original.type);
    form.append("subfolder", original.subfolder);
    form.append("original_ref", JSON.stringify({ filename: original.name, subfolder: original.subfolder, type: original.type }));
    const response = await api.fetchApi("/upload/mask", { method: "POST", body: form });
    if (!response.ok) throw new Error("无法将 Qwen Image 2.1 局部蒙版交给本地 ComfyUI。");
    return response.json();
}

function tempImageRef({ subfolder, name }) {
    return `${subfolder ? `${subfolder}/` : ""}${name} [temp]`;
}

function executionError(result) {
    const message = result?.status?.messages?.find(([event]) => event === "execution_error");
    return message?.[1]?.exception_message;
}

async function waitForImage(promptId, onStatus) {
    for (;;) {
        const history = await api.fetchApi(`/history/${encodeURIComponent(promptId)}`);
        if (!history.ok) throw new Error("无法查询本地 Qwen Image 2.1 图像任务。");
        const result = (await history.json())[promptId];
        if (!result) {
            onStatus?.("等待 ComfyUI 处理");
            await new Promise(resolve => setTimeout(resolve, 600));
            continue;
        }
        const error = executionError(result);
        if (error) throw new Error(error);
        const file = result.outputs?.["489"]?.images?.[0];
        if (!file) throw new Error("Qwen Image 2.1 没有返回图片。");
        const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? "", type: file.type ?? "output" });
        const response = await api.fetchApi(`/view?${query}`);
        if (!response.ok) throw new Error("无法读取 Qwen Image 2.1 图像结果。");
        return [await response.blob()];
    }
}

async function createPrompt(node, { mode, image, prompt, size, edit, onStatus }) {
    const generating = mode === "generate";
    const resolution = generating && generateResolutions.get(size);
    if (generating && !resolution) throw new Error("请选择 Qwen Image 2.1 的生图尺寸。");

    let uploaded = [];
    let unmaskedImage;
    if (!generating) {
        if (!image) throw new Error("Qwen Image 2.1 修图需要先选择原图。");
        const prepared = edit ? await prepareEdit(image, prompt, edit) : { image, prompt, references: [] };
        if (prepared.references.length > referenceSlots)
            throw new Error(`Qwen Image 2.1 修图最多支持 ${referenceSlots} 张额外参考图。`);

        prompt = prepared.prompt;
        onStatus?.("上传 Qwen Image 2.1 修图素材");
        uploaded = await Promise.all([
            uploadImage(prepared.image, 0),
            ...prepared.references.map((file, index) => uploadImage(file, index + 1)),
        ]);
        if (prepared.mask) {
            unmaskedImage = uploaded[0];
            uploaded[0] = await uploadMask(unmaskedImage, prepared.mask);
        }
    }
    const response = await fetch(workflowUrl);
    if (!response.ok) throw new Error("无法读取内置 Qwen Image 2.1 工作流。");
    const workflow = await response.json();
    const graph = new node.graph.constructor();
    graph.configure(workflow);
    const promptData = await app.graphToPrompt(graph);
    const output = promptData.output;
    const values = settingsFor(node);

    if (generating) Object.assign(output["13"].inputs, resolution);
    output["470"].inputs.prompt = prompt;
    output["469"].inputs.unet_name = values.unet_name;
    output["471"].inputs.clip_name = values.clip_name;
    output["472"].inputs.vae_name = values.vae_name;

    let model = ["469", 0];
    for (const [id, name, strength] of [
        ["499", values.lora_name, values.lora_strength],
        ["500", values.lora_2_name, values.lora_2_strength],
    ]) {
        if (!name || name === "不使用 LoRA") {
            delete output[id];
            continue;
        }
        Object.assign(output[id].inputs, { model, lora_name: name, strength_model: strength });
        model = [id, 0];
    }
    output["475"].inputs.model = model;
    output["475"].inputs.seed = Math.floor(Math.random() * 1_000_000_000_000_000);
    output["475"].inputs.steps = values.steps;

    for (const [index, id] of imageNodes.entries()) {
        const nodeId = String(id);
        const inputName = `images.image_${index + 1}`;
        if (index < uploaded.length) {
            output[nodeId].inputs.image = tempImageRef(uploaded[index]);
            output["470"].inputs[inputName] = [nodeId, 0];
        } else {
            delete output[nodeId];
            delete output["470"].inputs[inputName];
        }
    }
    if (unmaskedImage) {
        delete output["13"];
        delete output["473"];
        const image = ["487", 0];
        const mask = ["487", 1];
        // Match Qwen's reference scale without cropping the painted region.
        output["501"] = {
            class_type: "ImageScaleToTotalPixels",
            inputs: { image, upscale_method: "lanczos", megapixels: (output["470"].inputs.resolution / 1024) ** 2, resolution_steps: 32 },
        };
        output["502"] = {
            class_type: "VAEEncodeForInpaint",
            inputs: { pixels: ["501", 0], vae: ["472", 0], mask, grow_mask_by: 0 },
        };
        output["475"].inputs.latent_image = ["502", 0];
        output["503"] = {
            class_type: "ImageCompositeMasked",
            inputs: { destination: ["505", 0], source: ["474", 0], mask, x: 0, y: 0, resize_source: true },
        };
        // The mask upload replaces the alpha channel, so composite over the original upload.
        output["504"] = { class_type: "LoadImage", inputs: { image: tempImageRef(unmaskedImage) } };
        output["505"] = { class_type: "JoinImageWithAlpha", inputs: { image: ["504", 0], alpha: ["504", 1] } };
        output["489"].inputs.images = ["503", 0];
    }
    return output;
}

registerImageWorkflow("ImagesEditQwenImage21Ref2IWorkflow", {
    label: "Qwen Image 2.1 参考图",
    generateLabel: "qwen-image2.1",
    modes: ["generate", "edit"],
    generateSizes,
    presetSizesOnly: true,
    editTools: ["prompt", "mask"],
    referenceSlots,
    async run(request) {
        const { node, mode, onStatus } = request;
        const output = await createPrompt(node, request);
        const action = mode === "generate" ? "生图" : "修图";
        onStatus?.(`提交 Qwen Image 2.1 ${action}任务`);
        const result = await api.queuePrompt(0, { output, workflow: node.graph.serialize() });
        if (!result.prompt_id) throw new Error(`Qwen Image 2.1 ${action}任务提交失败。`);
        return waitForImage(result.prompt_id, onStatus);
    },
});
