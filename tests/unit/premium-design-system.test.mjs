import {createElement as h} from "react";
import {describe,expect,it} from "vitest";
import {renderToStaticMarkup} from "react-dom/server";
import {AionOrb} from "../../src/features/design-system/AionOrb.js";
import {Button,ErrorState,IconButton,StatusBadge} from "../../src/features/design-system/Primitives.js";

describe("premium visual primitives",()=>{
  it("displays a specific waiting state instead of claiming execution",()=>{
    const html=renderToStaticMarkup(h(AionOrb,{state:"waiting",label:"Na fila",announce:true}));
    expect(html).toContain('data-state="waiting"');
    expect(html).toContain('role="status"');
    expect(html).toContain("Na fila");
    expect(html).not.toContain("Pensando");
  });

  it("localizes labels and does not announce status twice by default",()=>{
    const html=renderToStaticMarkup(h(AionOrb,{state:"executing",locale:"en-US"}));
    expect(html).toContain("Working");
    expect(html).not.toContain('role="status"');
    const decorative=renderToStaticMarkup(h(AionOrb,{state:"thinking",showLabel:false}));
    expect(decorative).toContain('aria-hidden="true"');
    expect(decorative).not.toContain("Pensando");
  });

  it("starts motion off on the server, pending actual foreground state",()=>{
    const html=renderToStaticMarkup(h(AionOrb,{state:"speaking",locale:"es-ES"}));
    expect(html).toContain('data-motion="still"');
    expect(html).toContain("Hablando");
  });

  it("uses native safe button defaults and gives icon controls names",()=>{
    expect(renderToStaticMarkup(h(IconButton,{label:"Abrir detalhes",children:h("svg")})))
      .toMatch(/<button[^>]*aria-label="Abrir detalhes"[^>]*type="button"/);
    expect(renderToStaticMarkup(h(Button,{disabled:true},"Enviar"))).toContain("disabled");
    expect(renderToStaticMarkup(h(Button,{type:"submit"},"Salvar"))).toContain('type="submit"');
  });

  it("does not make color the only status cue or nest recovery controls in an alert",()=>{
    expect(renderToStaticMarkup(h(StatusBadge,{tone:"warning"},"Aguardando"))).toContain("Aguardando");
    const html=renderToStaticMarkup(h(ErrorState,{title:"Falha na conexão",action:h(Button,null,"Tentar novamente")}));
    expect(html).toMatch(/role="alert"><p[^>]*>Falha na conexão<\/p><\/div><button/);
  });
});
