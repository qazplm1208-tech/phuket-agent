import type { SubagentHarnessState } from '../../../shared/types';
import { ClientPanel, type ClientPanelProps } from './Deployment';
export function SubagentHarnessPanel(props: ClientPanelProps & { items: SubagentHarnessState[] }) { return <ClientPanel {...props}/>; }
