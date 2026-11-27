import type { ChartPalette } from "@percho/shared";

export const chartPalettes: Record<ChartPalette, { light: string[]; dark: string[] }> = {
	sky: {
		light: ["#518EFF", "#20BFC1", "#FFBD5B", "#A58AFF", "#FF83B2", "#61C7F0"],
		dark: ["#83ACFF", "#46D8D2", "#FFD17F", "#BDA4FF", "#FFA0C8", "#86DAFF"],
	},
	berry: {
		light: ["#F777AD", "#A18AFF", "#5AB7F5", "#FFC46D", "#43CDB3", "#FF9A7F"],
		dark: ["#FF9BC5", "#BDA7FF", "#86CCFF", "#FFD58F", "#70DFCA", "#FFB39D"],
	},
	lagoon: {
		light: ["#20C5AC", "#56A8FF", "#A2D870", "#B69AFF", "#FFD16C", "#FF8BB7"],
		dark: ["#57DFC8", "#84C2FF", "#B8E799", "#CEB5FF", "#FFDF96", "#FFADD0"],
	},
	sunny: {
		light: ["#FFAA53", "#FF7E9E", "#729DFF", "#45CCB8", "#B597FF", "#FFD467"],
		dark: ["#FFC37D", "#FFA0B8", "#9BB9FF", "#76E0CF", "#CBB1FF", "#FFE49D"],
	},
};
