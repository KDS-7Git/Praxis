import { lintTikz } from './src/ai/diagrams.js';
const bad = `\\begin{tikzpicture}
\\node[draw] (headers) at (0,0) {Headers};
\\draw[->] (headers) -- node[left,xshift=-1cm] {Body} (req_body);
\\end{tikzpicture}`;
const good = `\\begin{tikzpicture}
\\node[draw] (a) at (0,0) {A};
\\node[draw] (b) [below=of a] {B};
\\draw[-Stealth] (a) -- (b);
\\draw[->] (a.east) to[bend left] (b.east);
\\end{tikzpicture}`;
const coords = `\\begin{tikzpicture}
\\draw[->] (0,0) -- (3,0);
\\draw (current bounding box.north) circle (1pt);
\\end{tikzpicture}`;
const loop = `\\begin{tikzpicture}
\\foreach \\i in {0,1,2} { \\node[draw] (c\\i) at (\\i,0) {\\i}; }
\\draw[->] (c0) -- (c2);
\\end{tikzpicture}`;
console.log('bad   ->', lintTikz(bad));
console.log('good  ->', lintTikz(good));
console.log('coords->', lintTikz(coords));
console.log('loop  ->', lintTikz(loop));
