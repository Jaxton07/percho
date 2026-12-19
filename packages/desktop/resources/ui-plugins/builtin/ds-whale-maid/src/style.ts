// Pivot positions are in the common 440 × 512 artboard. Leave the shoes planted.
export const css = `
.whale, .whale :is(.lean,.motion,.breath,img) {
	position:absolute; inset:0; width:100%; height:100%; transform-origin:42% 94%;
}
.whale { font:600 11px/1.25 system-ui,sans-serif; isolation:isolate }
.whale .lean { transition:transform .35s cubic-bezier(.2,.95,.35,1.6) }
.whale .breath { animation:inhale 4.6s ease-in-out infinite }
.whale .tail { z-index:-1; transform-origin:84% 76%; animation:fluke 4.9s ease-in-out infinite }
.whale .curl { transform-origin:38% 8%; animation:tuft 3.75s ease-in-out infinite }
.whale .palm { transform-origin:25.6% 57.6%; animation:hello .56s ease-in-out 3 }
.whale .hand { transform-origin:55.5% 67%; animation:keys 1.58s ease-in-out infinite }
.whale[data-pose=type] .motion { animation:focus 4s ease-in-out infinite }
.whale[data-pose=read] .motion { animation:scan 5s ease-in-out infinite }
.whale[data-pose=think] .motion { animation:ponder 4.5s ease-in-out infinite }
.whale[data-pose=lift] .lean { transform-origin:43% 14%; transition:transform 130ms ease-out }
.whale[data-pose=lift] .motion { transform-origin:43% 14%; animation:dangle 1.55s ease-in-out infinite }
.whale[data-pose=land] .motion { animation:land .53s ease-out }
.whale[data-pose=splash] .tail { animation:splash .48s ease-in-out 3 }
.whale[data-pose=splash] .motion { animation:tickle .72s ease-in-out 2 }
.whale[data-pose=pat] .motion { animation:nuzzle .8s ease-in-out 2 }
.whale[data-pose=snack] .motion { animation:nibble 1.74s ease-in-out 2 }
.whale[data-pose=tea] .motion { animation:sip 4.1s ease-in-out }
.whale[data-pose=music] .motion { animation:sway 1.9s ease-in-out infinite }
.whale[data-pose=music] .tail { animation:fluke 1.9s ease-in-out infinite }
.whale[data-pose=cheer] .motion { animation:hop .78s ease-in-out 2 }
.whale[data-pose=love] .motion { animation:heart 1.9s ease-in-out }
.whale[data-pose=yawn] .motion { animation:yawn 2.3s ease-in-out }
.whale[data-pose=stretch] .motion { animation:stretch 1.6s ease-in-out }
.whale[data-pose=sad] .motion { animation:lower 2.4s ease-in-out }
.whale:is([data-pose=sleep],[data-pose=doze]) .breath { animation:rest 5.5s ease-in-out infinite }
.whale[data-pose=doze] .tail { animation-duration:9s }
@keyframes inhale { 50% { transform:translateY(-.55%) scaleY(1.009) } }
@keyframes rest { 50% { transform:rotate(-1.2deg) scaleY(.98) } }
@keyframes tuft { 20% { transform:rotate(-4deg) } 55% { transform:rotate(5deg) } 80% { transform:rotate(-1deg) } }
@keyframes fluke { 22% { transform:rotate(9deg) } 42% { transform:rotate(-3deg) } 64% { transform:rotate(6deg) } }
@keyframes splash { 32% {transform:rotate(21deg)} 73% {transform:rotate(-7deg)} }
@keyframes hello { 25% { transform:rotate(-18deg) } 75% { transform:rotate(14deg) } }
@keyframes keys {
	0%,14%,27%,36%,52%,62%,100% {transform:rotate(0)}
	6%,31%,57% {transform:rotate(7deg)} 20%,46% {transform:rotate(4deg)}
}
@keyframes focus { 24%,48% { transform:rotate(-1deg) } 74% {transform:rotate(1deg)} }
@keyframes scan { 40%,84% {transform:rotate(-2deg)} 55% {transform:rotate(1deg)} }
@keyframes ponder { 20%,34% {transform:rotate(4deg)} 65% {transform:rotate(-2deg)} }
@keyframes dangle { 25% {transform:rotate(-4deg) translateY(1%)} 75% {transform:rotate(4deg) translateY(2%)} }
@keyframes land { 0% {transform:translateY(-5%)} 25% {transform:scale(1.04,.94)} 61% {transform:translateY(-2%)} 80% {transform:scaleY(.99)} }
@keyframes tickle { 22% {transform:rotate(-4deg)} 64% {transform:rotate(2deg)} }
@keyframes nuzzle { 32% {transform:rotate(-4deg) translateY(1%)} 70% {transform:rotate(2deg)} }
@keyframes nibble { 16%,40%,63% {transform:rotate(-2deg) translateY(1.5%)} 26%,52% {transform:rotate(1deg)} }
@keyframes sip { 33%,60% {transform:rotate(4deg)} 78% {transform:rotate(-1deg)} }
@keyframes sway { 25% {transform:rotate(-4deg)} 75% {transform:rotate(4deg)} }
@keyframes hop { 14% {transform:scaleY(.97)} 43% {transform:translateY(-7%) rotate(3deg)} 72% {transform:scaleY(.97)} }
@keyframes heart { 16%,38% {transform:translateY(-2%) rotate(3deg)} 27% {transform:translateY(0)} }
@keyframes yawn { 45% {transform:rotate(4deg)} 86% {transform:rotate(-3deg)} }
@keyframes stretch { 30%,60% {transform:translateY(-3%) rotate(2deg)} }
@keyframes lower { 30%,65% {transform:rotate(-3deg) translateY(1%)} }
.whale .note {
	position:absolute; top:-19px; left:50%; transform:translateX(-50%);
	border:1px solid #ffffffb0; color:white; background:#1b3874ed; padding:3px 9px; border-radius:12px;
	box-shadow:0 2px 6px #11245320; white-space:nowrap; animation:appear .25s ease-out;
}
.whale[data-task=waiting] .note { background:#894611 }
.whale[data-task=error] .note { background:#993b59 }
@keyframes appear { from {opacity:0; transform:translate(-50%,5px)} }
.whale .particles {position:absolute; left:80%; top:29%; color:#ffd367; font-size:14px; filter:drop-shadow(0 1px 1px #2840746b)}
.whale .particles i {
	position:absolute; line-height:1; font-style:normal; opacity:0;
	--dx:8px; animation:rise 1.22s ease-out 1;
}
.whale .particles i:nth-child(2){ --dx:-8px; left:-6px; font-size:.72em; animation-delay:.24s }
.whale .particles i:nth-child(3){ --dx:13px; left:5px; font-size:.6em; animation-delay:.55s }
.whale:is([data-pose=love],[data-pose=pat]) .particles {color:#ff769e;left:70%;top:20%}
.whale[data-pose=sleep] .particles {left:63%;top:13%;color:#83baff}
.whale[data-pose=music] .particles {color:#6fb6ff}
.whale[data-pose=tea] .particles {top:51%;left:33%;color:#ffffffbc;transform:rotate(-12deg)}
.whale[data-pose=tea] .particles i {writing-mode:vertical-lr}
.whale:is([data-pose=sleep],[data-pose=music],[data-pose=tea],[data-pose=type],[data-pose=think]) i {
	animation-duration:2.6s;animation-iteration-count:infinite
}
.whale[data-pose=splash] .particles {left:91%;top:61%}
.whale[data-pose=type] .particles {left:11%;top:59%}
.whale .particles i:empty,.whale .target {
	width: .64em; height:.64em; border-radius:100%; border:1px solid #5b9de8;
	background:radial-gradient(circle at 29% 24%,white 0 9%,transparent 13%),linear-gradient(145deg,#c3f6ffbb,#4787e3bb 70%,#c2ffff);
	box-shadow:inset 0 0 0 1px #ffffffba;
}
.whale .target {
	position:absolute; display:grid; place-items:center; color:#142f64; width:21px; height:21px;
	background-color:#e1f9ff; transform:translate(-50%,-50%); animation:popIn .24s ease-out, drift 1.8s ease-in-out infinite;
	box-shadow:inset 0 0 0 1.5px white,0 2px 5px #23386966;
}
.whale .burst {
	position:absolute; width:20px; height:20px; border-radius:50%; border:2px dotted white;
	filter:drop-shadow(0 0 1px #559eff); transform:translate(-50%,-50%); animation:burst .32s ease-out forwards;
}
@keyframes burst { to {transform:translate(-50%,-50%) scale(2);opacity:0} }
@keyframes popIn { from {transform:translate(-50%,-50%) scale(.55);opacity:.3} }
@keyframes drift {50% {translate:0 -2px}}
@keyframes rise {
	0% {transform:translate(0,4px) scale(.45)}
	19% {opacity:1}
	72% {opacity:.84}
	100% {opacity:0;transform:translate(var(--dx),-26px) scale(1.14)}
}
.whale[data-still] * {animation:none!important;transition:none!important}
`;
