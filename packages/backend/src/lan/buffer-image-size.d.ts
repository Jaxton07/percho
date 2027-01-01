declare module "buffer-image-size" {
	export default function imageSize(buffer: Buffer): { type: string; width: number; height: number };
}
