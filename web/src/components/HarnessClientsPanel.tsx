import type { HarnessClientState } from '../../../shared/types';
import { ClientPanel, type ClientPanelProps } from './Deployment';
export function HarnessClientsPanel(props: ClientPanelProps & { items: HarnessClientState[] }) { return <ClientPanel {...props}/>; }
