import { useState } from 'react';
import { ArrowRight, BookOpen, Check, Database, Layers3, ChartNoAxesColumn, Sparkles, Workflow } from 'lucide-react';
import type { Page } from '../lib/display';
import { Btn, Modal, Notice } from './ui';

const chapters = [
  { title: '自动识别本机分组 / 独立端点', icon: Database, path: '/', body: '只读探测本机 Phuket Switch 分组，无需重复填写 Key。没有本机分组时，可手动添加任意 OpenAI 或 Anthropic 兼容端点。' },
  { title: '子代理 · gpt-astra-subagent', icon: Layers3, path: '/', body: '选定默认端点，按需添加跨分组 Profile，再部署到所选客户端。为模型设定上下文上限与分段压缩阈值；子代理开工前先与主代理核对目标、边界和交付细节。' },
  { title: '多代理编排（预览版）', icon: Workflow, path: '/harness', body: '主代理可自由分析代码、梳理架构并制定计划，默认将编码修改与测试验证委派给按任务命名的专家。派单时可参考模型短说明自由选模，并为每个模型或 Profile 单独绑定运行器。对话之间隔离，冲突资源在留言板按 FIFO 排队。分区总管（Zone Lead）默认关闭；开启后，轻量项目仍可用两层结构，复杂项目可用三层。主代理用 watch_categories 点名跨板检查；各层开工前均与上一级核对细节。' },
  { title: '合并用量统计与自动更新', icon: ChartNoAxesColumn, path: '/usage', body: '在同一份本地账本核对两种来源的词元、模型分布及缓存命中率。在设置中检查更新；安装新版后会再次显示本教程与新版亮点。' },
] as const;
export type TutorialMode = 'welcome' | 'update' | 'manual';
export function TutorialModal({ mode, version, dismiss, busy, error }: { mode: TutorialMode; version: string; dismiss: (path?: Page) => void; busy: boolean; error: string }) {
  const [active, setActive] = useState(0);
  const title = mode === 'welcome' ? '欢迎使用 Phuket Agent · 新手使用教程' : mode === 'update' ? `已更新至 v${version} · 使用教程与新版亮点` : 'Phuket Agent · 使用教程';
  const chapter = chapters[active];
  return <Modal title={title} eyebrow={`工作台指南  /  v${version}`} busy={busy} close={() => dismiss()} className="tutorial" footer={<><span className="row muted"><BookOpen size={14}/>使用教程</span><Btn tone="primary" icon={Check} disabled={busy} onClick={() => dismiss()}>{mode === 'welcome' ? '开始使用' : '我知道了'}</Btn></>}>
    {mode === 'update' && <div className="highlight"><Sparkles size={19}/><div><b>新版亮点</b><p>分区总管支持按项目混用两层与三层结构；监控新增定向跨板关注与分区汇报流。</p></div></div>}
    <div className="chapters">{chapters.map((c, i) => <div className={'chapter' + (active === i ? ' open' : '')} key={c.title}><button className="chapter-tab" aria-expanded={active === i} onClick={() => setActive(i)}><span className="chapter-index">0{i + 1}</span><c.icon size={17}/><b>{c.title}</b></button>
      {i === active && <div className="chapter-body"><p>{chapter.body}</p><Btn icon={ArrowRight} disabled={busy} onClick={() => dismiss(c.path)}>前往此页</Btn></div>}</div>)}</div>{error && <Notice error>{error}</Notice>}
  </Modal>;
}
