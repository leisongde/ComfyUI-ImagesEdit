from os.path import basename
from pathlib import PureWindowsPath

from comfy_api.latest import ComfyExtension, io
from server import PromptServer
import folder_paths

from .gpt import register_routes
from .member import register_member_routes
from .ocr import register_ocr_route


WEB_DIRECTORY = "./web"


class ImagesEditConsole(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ImagesEditConsole",
            display_name="图像主控台",
            category="ImagesEdit",
            description="打开图像工作台。仅在工作台内提交生图和修图任务。",
            inputs=[io.Autogrow.Input(
                "workflows",
                template=io.Autogrow.TemplatePrefix(
                    io.Custom("IMAGES_EDIT_WORKFLOW").Input("workflow"),
                    prefix="workflow_", min=0, max=32,
                ),
                optional=True,
            )],
            is_output_node=True,
        )

    @classmethod
    def execute(cls, workflows=None):
        return io.NodeOutput()


class ImagesEditMiniMaxH3Workflow(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        clip_names = folder_paths.get_filename_list("text_encoders")

        def default_clip(filename):
            if filename in clip_names:
                return filename
            return next((name for name in clip_names if basename(name) == filename), filename)

        return io.Schema(
            node_id="ImagesEditMiniMaxH3Workflow",
            display_name="MiniMax H3 图像修图",
            category="ImagesEdit",
            description="封装 MiniMax H3 图像修图工作流。连接图像主控台后，从图像工作台选择原图并提交修图任务。",
            inputs=[
                io.Combo.Input(
                    "unet_name",
                    options=folder_paths.get_filename_list("diffusion_models"),
                    default="minimax_image\\minimax_h3_image_pruned_w4a8.safetensors",
                    display_name="图像模型",
                ),
                io.Combo.Input(
                    "clip_name",
                    options=clip_names,
                    default=default_clip("qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"),
                    display_name="H3 主文本编码器",
                    tooltip="选择适配 MiniMax H3 的 5120 维文本编码器，例如 Qwen3-VL 32B。",
                ),
                io.Combo.Input(
                    "vae_name",
                    options=folder_paths.get_filename_list("vae"),
                    default="minimax_image\\minimax_h3_image_vae_fp16.safetensors",
                    display_name="VAE",
                ),
                io.Combo.Input(
                    "lora_name",
                    options=["不使用 LoRA", "", *folder_paths.get_filename_list("loras")],
                    default="minimax\\Motion_Repair_V2.safetensors",
                    display_name="LoRA 1",
                ),
                io.Float.Input("lora_strength", default=1.0, min=-100.0, max=100.0, step=0.05, display_name="LoRA 1 强度"),
                io.Int.Input("steps", default=6, min=1, max=1000, display_name="采样步数"),
                io.Float.Input("cfg", default=1.0, min=0.0, max=100.0, step=0.05, display_name="CFG"),
                io.Float.Input("denoise", default=1.0, min=0.0, max=1.0, step=0.01, advanced=True, display_name="去噪强度"),
                io.Boolean.Input("enable_pe", default=True, advanced=True, display_name="启用提示词增强"),
                io.Combo.Input(
                    "lora_2_name",
                    options=["不使用 LoRA", "", *folder_paths.get_filename_list("loras")],
                    default="不使用 LoRA",
                    display_name="LoRA 2",
                ),
                io.Float.Input("lora_2_strength", default=1.0, min=-100.0, max=100.0, step=0.05, display_name="LoRA 2 强度"),
                io.Combo.Input(
                    "pe_clip_name",
                    options=clip_names,
                    default=default_clip("qwen3.5_9b_w4a8_gptq.safetensors"),
                    display_name="PE 提示词编码器",
                    optional=True,
                ),
            ],
            outputs=[io.Custom("IMAGES_EDIT_WORKFLOW").Output(display_name="工作流")],
        )

    @classmethod
    def execute(cls, **settings):
        return io.NodeOutput(settings)


class ImagesEditQwenImage21Ref2IWorkflow(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        diffusion_models = folder_paths.get_filename_list("diffusion_models")
        text_encoders = folder_paths.get_filename_list("text_encoders")
        vae_models = folder_paths.get_filename_list("vae")
        lora_models = folder_paths.get_filename_list("loras")

        def default_name(options, filename):
            preferred = PureWindowsPath(filename)
            for name in options:
                if PureWindowsPath(name) == preferred:
                    return name
            return next((name for name in options if PureWindowsPath(name).name.lower() == preferred.name.lower()), filename)

        return io.Schema(
            node_id="ImagesEditQwenImage21Ref2IWorkflow",
            display_name="Qwen Image 2.1 参考图修图",
            category="ImagesEdit",
            description="封装 Qwen Image 2.1 参考图修图工作流。连接图像主控台后，从图像工作台选择原图和参考图并提交修图任务。",
            inputs=[
                io.Combo.Input(
                    "unet_name",
                    options=diffusion_models,
                    default=default_name(diffusion_models, "qwen_image_2.1\\qwen_image_2.1_turbo_int8_convrot.safetensors"),
                    display_name="图像模型",
                ),
                io.Combo.Input(
                    "clip_name",
                    options=text_encoders,
                    default=default_name(text_encoders, "qwen_image_2.1\\qwen3vl_8b_w4a8.safetensors"),
                    display_name="文本编码器",
                ),
                io.Combo.Input(
                    "vae_name",
                    options=vae_models,
                    default=default_name(vae_models, "qwen_image_2.1\\qwen_image_2.1_vae_bf16.safetensors"),
                    display_name="VAE",
                ),
                io.Combo.Input(
                    "lora_name",
                    options=["不使用 LoRA", "", *lora_models],
                    default="不使用 LoRA",
                    display_name="LoRA 1",
                ),
                io.Float.Input("lora_strength", default=1.0, min=-100.0, max=100.0, step=0.05, display_name="LoRA 1 强度"),
                io.Int.Input("steps", default=25, min=1, max=1000, display_name="采样步数"),
                io.Combo.Input(
                    "lora_2_name",
                    options=["不使用 LoRA", "", *lora_models],
                    default="不使用 LoRA",
                    display_name="LoRA 2",
                ),
                io.Float.Input("lora_2_strength", default=1.0, min=-100.0, max=100.0, step=0.05, display_name="LoRA 2 强度"),
            ],
            outputs=[io.Custom("IMAGES_EDIT_WORKFLOW").Output(display_name="工作流")],
        )

    @classmethod
    def execute(cls, **settings):
        return io.NodeOutput(settings)


class ImagesEditExtension(ComfyExtension):
    async def get_node_list(self):
        return [ImagesEditConsole, ImagesEditMiniMaxH3Workflow, ImagesEditQwenImage21Ref2IWorkflow]


async def comfy_entrypoint():
    register_routes(PromptServer.instance.routes)
    register_member_routes(PromptServer.instance.routes)
    register_ocr_route(PromptServer.instance.routes)
    return ImagesEditExtension()

