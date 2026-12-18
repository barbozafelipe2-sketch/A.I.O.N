import {Component,type ReactNode} from "react";

type Props={children:ReactNode;returnToChat:()=>void};
/** A failed lazy module cannot unmount the active conversation or its draft. */
export class DeskBoundary extends Component<Props,{failed:boolean}>{
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true};}
  render(){
    if(!this.state.failed)return this.props.children;
    return <section className="space-y-3">
      <p role="alert">Não consegui carregar esta área. Sua conversa e seu rascunho continuam disponíveis.</p>
      <button type="button" className="min-h-11 underline" onClick={this.props.returnToChat}>Voltar para a conversa</button>
    </section>;
  }
}
