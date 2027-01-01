export const css = `
.asuka,.asuka :is(.tilt,.motion,.breath,img) {
 position:absolute; inset:0;width:100%;height:100%;transform-origin:47% 96%;
}
.asuka {isolation:isolate; font:600 11px/1.3 system-ui,sans-serif;color:white}
.asuka .tilt {transition:transform .3s ease-out}
.asuka .breath {animation:breathe 3.6s ease-in-out infinite}
.asuka .lock {transform-origin:76% 28%;animation:hair 4.4s ease-in-out infinite}
.asuka .left {transform-origin:32% 60%;animation:steer 2.4s ease-in-out infinite}
.asuka .right {transform-origin:64% 60%;animation:steer 2.4s -.9s ease-in-out infinite reverse}
.asuka .foot {transform-origin:36% 79%;animation:stamp 2.4s ease-in-out infinite}
.asuka .kick {transform-origin:32% 76%;animation:kick .66s ease-in-out infinite}
.asuka[data-pose=lift] .tilt {transform-origin:49% 19%; transition-duration:.12s}
.asuka[data-pose=lift] .motion {transform-origin:49% 19%;animation:swing 1.15s ease-in-out infinite}
.asuka[data-pose=land] .motion {animation:impact .48s ease-out}
.asuka[data-pose=salute] .motion {animation:attention .62s ease-out}
.asuka[data-pose=think] .motion {animation:ponder 5s ease-in-out infinite}
.asuka[data-pose=shy] .motion {animation:turn 1.7s ease-in-out}
.asuka[data-pose=angry] .motion {animation:shake .45s ease-out 2}
.asuka[data-pose=pout] .motion {animation:shake .45s ease-out}
.asuka[data-pose=victory] .motion {animation:leap .73s ease-in-out 2}
.asuka[data-pose=train] .motion {animation:boxing 1.38s ease-in-out infinite}
.asuka[data-pose=game] .motion {animation:playing 2.8s ease-in-out infinite}
.asuka[data-pose=headset] .motion {animation:listen 3s ease-in-out infinite}
.asuka[data-pose=nap] .motion {animation:nod 5.45s ease-in-out infinite}
.asuka[data-pose=yawn] .motion {animation:yawn 2.2s ease-in-out}
.asuka[data-pose=stretch] .motion {animation:stretch 1.75s ease-in-out}
@keyframes breathe{50%{transform:scaleY(1.012)}}
@keyframes hair{27%{transform:rotate(-2deg)}64%{transform:rotate(4deg)}}
@keyframes steer{22%,35%{transform:rotate(5deg)}58%{transform:rotate(-3deg)}82%{transform:rotate(2deg)}}
@keyframes stamp{10%,31%{transform:rotate(9deg)}16%,38%{transform:rotate(-7deg)}22%,45%{transform:none}}
@keyframes kick{28%{transform:rotate(8deg)}76%{transform:rotate(-6deg)}}
@keyframes swing{25%{transform:rotate(4deg) translateY(-1%)}75%{transform:rotate(-4deg) translateY(1%)}}
@keyframes impact{0%{transform:translateY(-6%)}26%{transform:scale(1.035,.93)}58%{transform:translateY(-2%)}}
@keyframes attention{0%{transform:rotate(-3deg) scaleY(.97)}50%{transform:rotate(1deg) translateY(-2%)}}
@keyframes ponder{25%,48%{transform:rotate(-3deg)}72%{transform:rotate(1deg)}}
@keyframes turn{23%,66%{transform:rotate(4deg)}}
@keyframes shake{18%,64%{transform:rotate(3deg)}40%,82%{transform:rotate(-2deg)}}
@keyframes leap{12%,78%{transform:scaleY(.97)}42%{transform:translateY(-7%) rotate(-3deg)}}
@keyframes boxing{18%,65%{transform:rotate(-4deg) translateX(-3%)}36%,84%{transform:rotate(3deg) scaleY(.97)}}
@keyframes playing{23%,42%{transform:rotate(2deg)}59%,67%{transform:rotate(-2deg)}}
@keyframes listen{14%,38%{transform:rotate(3deg)}60%{transform:rotate(-1deg)}}
@keyframes nod{34%,65%{transform:rotate(-3deg) scaleY(.98)}74%{transform:rotate(1deg)}}
@keyframes yawn{55%{transform:rotate(3deg) scaleY(.98)}}
@keyframes stretch{32%,62%{transform:scaleY(1.03) rotate(-2deg)}}
.asuka :is(.callout,.score,.track,.target) {position:absolute;left:50%;transform:translateX(-50%);background:#311f2aee;border:1px solid #fff9;border-radius:12px;box-shadow:0 1px 4px #21081f35}
.asuka .callout {top:-20px;padding:3px 8px;white-space:nowrap}
.asuka[data-pose=wait] .callout {background:#924517}
.asuka[data-pose=angry] .callout,.asuka [data-miss] {background:#a12332}
.asuka .track {top:100%;width:92%;height:12px}
.asuka .track b {position:absolute;top:1px;bottom:1px;left:50%;transform:translateX(-50%);background:#137762;border-inline:2px solid #96ffdd}
.asuka .track i {position:absolute;width:4px;top:-3px;height:18px;background:white;border-radius:3px;box-shadow:0 0 2px 1px #422436ba;animation:sweep linear alternate infinite}
@keyframes sweep {from{left:0}to{left:calc(100% - 4px)}}
.asuka .score {top:49%;left:91%;font:700 11px/18px monospace;min-width:25px;text-align:center;padding:0 3px;animation:ping .28s ease-out}
.asuka .target {width:22px;line-height:22px;transform:translate(-50%,-50%);background:#08715d;border:2px solid white;text-align:center}
@keyframes ping {from{transform:translateX(-50%) scale(1.3)}}
.asuka .telemetry {position:absolute;left:88%;top:60%;display:flex;gap:1px;align-items:end;height:12px}
.asuka .telemetry i{background:#69ffd4;box-shadow:0 0 1px 1px #17364588;width:2px;height:11px;transform-origin:bottom;animation:bar .83s infinite alternate}
.asuka .telemetry i:nth-child(2){animation-delay:-.5s}
.asuka .telemetry i:nth-child(3){animation-delay:-.3s}
.asuka .telemetry i:nth-child(4){animation-delay:-.7s}
@keyframes bar {0%,50%{transform:scaleY(.34)}33%,100%{transform:scaleY(1)}}
.asuka :is(.anger,.zzz,.spark){position:absolute;top:14%;left:81%;font-size:16px;filter:drop-shadow(0 1px 1px #45263377)}
.asuka .anger {animation:shake .48s}
.asuka .zzz {color:#99bafb;animation:drift 2.8s infinite}
.asuka .spark {color:#ffcf53;animation:drift 1s infinite}
@keyframes drift {0%{transform:translateY(4px) scale(.5);opacity:0}30%,64%{opacity:1}100%{transform:translate(8px,-19px);opacity:0}}
.asuka[data-still] * {animation:none!important;transition:none!important}
`;
