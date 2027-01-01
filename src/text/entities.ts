/**
 * The HTML entity reference: every named entity of the standard and any
 * numeric one, as the character it stands for.
 * Code that asks what a character means (edge marks, say) asks it of `&copy;` and
 * of `©` in the same way through this table.
 */

/**
 * Every named entity of the HTML standard (2125), generated from its list: a
 * character, then its names, one character per line.
 */
const TABLE =
  '\u{9} Tab\n! excl\n" QUOT quot\n# num\n$ dollar\n% percnt\n& AMP amp\n\u{27} apos\n( lpar\n) rpar\n* ast midast\n+ plus\n, comma\n' +
  '. period\n/ sol\n: colon\n; semi\n< LT lt\n<⃒ nvlt\n= equals\n=⃥ bne\n> GT gt\n>⃒ nvgt\n? quest\n@ commat\n[ lbrack lsqb\n\u{5c} bsol\n] rbrack rsqb\n' +
  '^ Hat\n_ UnderBar lowbar\n` DiacriticalGrave grave\nfj fjlig\n{ lbrace lcub\n| VerticalLine verbar vert\n} rbrace rcub\n\u{a0} NonBreakingSpace nbsp\n' +
  '¡ iexcl\n¢ cent\n£ pound\n¤ curren\n¥ yen\n¦ brvbar\n§ sect\n¨ Dot DoubleDot die uml\n© COPY copy\nª ordf\n« laquo\n¬ not\n\u{ad} shy\n' +
  '® REG circledR reg\n¯ macr strns\n° deg\n± PlusMinus plusmn pm\n² sup2\n³ sup3\n´ DiacriticalAcute acute\nµ micro\n¶ para\n' +
  '· CenterDot centerdot middot\n¸ Cedilla cedil\n¹ sup1\nº ordm\n» raquo\n¼ frac14\n½ frac12 half\n¾ frac34\n¿ iquest\nÀ Agrave\nÁ Aacute\nÂ Acirc\n' +
  'Ã Atilde\nÄ Auml\nÅ Aring angst\nÆ AElig\nÇ Ccedil\nÈ Egrave\nÉ Eacute\nÊ Ecirc\nË Euml\nÌ Igrave\nÍ Iacute\nÎ Icirc\nÏ Iuml\nÐ ETH\nÑ Ntilde\n' +
  'Ò Ograve\nÓ Oacute\nÔ Ocirc\nÕ Otilde\nÖ Ouml\n× times\nØ Oslash\nÙ Ugrave\nÚ Uacute\nÛ Ucirc\nÜ Uuml\nÝ Yacute\nÞ THORN\nß szlig\nà agrave\ná aacute\n' +
  'â acirc\nã atilde\nä auml\nå aring\næ aelig\nç ccedil\nè egrave\né eacute\nê ecirc\në euml\nì igrave\ní iacute\nî icirc\nï iuml\nð eth\nñ ntilde\n' +
  'ò ograve\nó oacute\nô ocirc\nõ otilde\nö ouml\n÷ div divide\nø oslash\nù ugrave\nú uacute\nû ucirc\nü uuml\ný yacute\nþ thorn\nÿ yuml\nĀ Amacr\n' +
  'ā amacr\nĂ Abreve\nă abreve\nĄ Aogon\ną aogon\nĆ Cacute\nć cacute\nĈ Ccirc\nĉ ccirc\nĊ Cdot\nċ cdot\nČ Ccaron\nč ccaron\nĎ Dcaron\nď dcaron\nĐ Dstrok\n' +
  'đ dstrok\nĒ Emacr\nē emacr\nĖ Edot\nė edot\nĘ Eogon\nę eogon\nĚ Ecaron\ně ecaron\nĜ Gcirc\nĝ gcirc\nĞ Gbreve\nğ gbreve\nĠ Gdot\nġ gdot\nĢ Gcedil\n' +
  'Ĥ Hcirc\nĥ hcirc\nĦ Hstrok\nħ hstrok\nĨ Itilde\nĩ itilde\nĪ Imacr\nī imacr\nĮ Iogon\nį iogon\nİ Idot\nı imath inodot\nĲ IJlig\nĳ ijlig\nĴ Jcirc\n' +
  'ĵ jcirc\nĶ Kcedil\nķ kcedil\nĸ kgreen\nĹ Lacute\nĺ lacute\nĻ Lcedil\nļ lcedil\nĽ Lcaron\nľ lcaron\nĿ Lmidot\nŀ lmidot\nŁ Lstrok\nł lstrok\nŃ Nacute\n' +
  'ń nacute\nŅ Ncedil\nņ ncedil\nŇ Ncaron\nň ncaron\nŉ napos\nŊ ENG\nŋ eng\nŌ Omacr\nō omacr\nŐ Odblac\nő odblac\nŒ OElig\nœ oelig\nŔ Racute\nŕ racute\n' +
  'Ŗ Rcedil\nŗ rcedil\nŘ Rcaron\nř rcaron\nŚ Sacute\nś sacute\nŜ Scirc\nŝ scirc\nŞ Scedil\nş scedil\nŠ Scaron\nš scaron\nŢ Tcedil\nţ tcedil\nŤ Tcaron\n' +
  'ť tcaron\nŦ Tstrok\nŧ tstrok\nŨ Utilde\nũ utilde\nŪ Umacr\nū umacr\nŬ Ubreve\nŭ ubreve\nŮ Uring\nů uring\nŰ Udblac\nű udblac\nŲ Uogon\nų uogon\n' +
  'Ŵ Wcirc\nŵ wcirc\nŶ Ycirc\nŷ ycirc\nŸ Yuml\nŹ Zacute\nź zacute\nŻ Zdot\nż zdot\nŽ Zcaron\nž zcaron\nƒ fnof\nƵ imped\nǵ gacute\nȷ jmath\nˆ circ\n' +
  'ˇ Hacek caron\n˘ Breve breve\n˙ DiacriticalDot dot\n˚ ring\n˛ ogon\n˜ DiacriticalTilde tilde\n˝ DiacriticalDoubleAcute dblac\n\u{311} DownBreve\n' +
  'Α Alpha\nΒ Beta\nΓ Gamma\nΔ Delta\nΕ Epsilon\nΖ Zeta\nΗ Eta\nΘ Theta\nΙ Iota\nΚ Kappa\nΛ Lambda\nΜ Mu\nΝ Nu\nΞ Xi\nΟ Omicron\nΠ Pi\nΡ Rho\nΣ Sigma\n' +
  'Τ Tau\nΥ Upsilon\nΦ Phi\nΧ Chi\nΨ Psi\nΩ Omega ohm\nα alpha\nβ beta\nγ gamma\nδ delta\nε epsi epsilon\nζ zeta\nη eta\nθ theta\nι iota\nκ kappa\n' +
  'λ lambda\nμ mu\nν nu\nξ xi\nο omicron\nπ pi\nρ rho\nς sigmaf sigmav varsigma\nσ sigma\nτ tau\nυ upsi upsilon\nφ phi\nχ chi\nψ psi\nω omega\n' +
  'ϑ thetasym thetav vartheta\nϒ Upsi upsih\nϕ phiv straightphi varphi\nϖ piv varpi\nϜ Gammad\nϝ digamma gammad\nϰ kappav varkappa\nϱ rhov varrho\n' +
  'ϵ epsiv straightepsilon varepsilon\n϶ backepsilon bepsi\nЁ IOcy\nЂ DJcy\nЃ GJcy\nЄ Jukcy\nЅ DScy\nІ Iukcy\nЇ YIcy\nЈ Jsercy\nЉ LJcy\nЊ NJcy\nЋ TSHcy\n' +
  'Ќ KJcy\nЎ Ubrcy\nЏ DZcy\nА Acy\nБ Bcy\nВ Vcy\nГ Gcy\nД Dcy\nЕ IEcy\nЖ ZHcy\nЗ Zcy\nИ Icy\nЙ Jcy\nК Kcy\nЛ Lcy\nМ Mcy\nН Ncy\nО Ocy\nП Pcy\nР Rcy\n' +
  'С Scy\nТ Tcy\nУ Ucy\nФ Fcy\nХ KHcy\nЦ TScy\nЧ CHcy\nШ SHcy\nЩ SHCHcy\nЪ HARDcy\nЫ Ycy\nЬ SOFTcy\nЭ Ecy\nЮ YUcy\nЯ YAcy\nа acy\nб bcy\nв vcy\nг gcy\n' +
  'д dcy\nе iecy\nж zhcy\nз zcy\nи icy\nй jcy\nк kcy\nл lcy\nм mcy\nн ncy\nо ocy\nп pcy\nр rcy\nс scy\nт tcy\nу ucy\nф fcy\nх khcy\nц tscy\nч chcy\n' +
  'ш shcy\nщ shchcy\nъ hardcy\nы ycy\nь softcy\nэ ecy\nю yucy\nя yacy\nё iocy\nђ djcy\nѓ gjcy\nє jukcy\nѕ dscy\nі iukcy\nї yicy\nј jsercy\nљ ljcy\nњ njcy\n' +
  'ћ tshcy\nќ kjcy\nў ubrcy\nџ dzcy\n\u{2002} ensp\n\u{2003} emsp\n\u{2004} emsp13\n\u{2005} emsp14\n\u{2007} numsp\n\u{2008} puncsp\n' +
  '\u{2009} ThinSpace thinsp\n\u{200a} VeryThinSpace hairsp\n' +
  '\u{200b} NegativeMediumSpace NegativeThickSpace NegativeThinSpace NegativeVeryThinSpace ZeroWidthSpace\n\u{200c} zwnj\n\u{200d} zwj\n\u{200e} lrm\n' +
  '\u{200f} rlm\n‐ dash hyphen\n– ndash\n— mdash\n― horbar\n‖ Verbar Vert\n‘ OpenCurlyQuote lsquo\n’ CloseCurlyQuote rsquo rsquor\n‚ lsquor sbquo\n' +
  '“ OpenCurlyDoubleQuote ldquo\n” CloseCurlyDoubleQuote rdquo rdquor\n„ bdquo ldquor\n† dagger\n‡ Dagger ddagger\n• bull bullet\n‥ nldr\n… hellip mldr\n' +
  '‰ permil\n‱ pertenk\n′ prime\n″ Prime\n‴ tprime\n‵ backprime bprime\n‹ lsaquo\n› rsaquo\n‾ OverBar oline\n⁁ caret\n⁃ hybull\n⁄ frasl\n⁏ bsemi\n' +
  '⁗ qprime\n\u{205f} MediumSpace\n\u{205f}\u{200a} ThickSpace\n\u{2060} NoBreak\n\u{2061} ApplyFunction af\n\u{2062} InvisibleTimes it\n' +
  '\u{2063} InvisibleComma ic\n€ euro\n⃛ TripleDot tdot\n⃜ DotDot\nℂ Copf complexes\n℅ incare\nℊ gscr\nℋ HilbertSpace Hscr hamilt\nℌ Hfr Poincareplane\n' +
  'ℍ Hopf quaternions\nℎ planckh\nℏ hbar hslash planck plankv\nℐ Iscr imagline\nℑ Ifr Im image imagpart\nℒ Laplacetrf Lscr lagran\nℓ ell\nℕ Nopf naturals\n' +
  '№ numero\n℗ copysr\n℘ weierp wp\nℙ Popf primes\nℚ Qopf rationals\nℛ Rscr realine\nℜ Re Rfr real realpart\nℝ Ropf reals\n℞ rx\n™ TRADE trade\n' +
  'ℤ Zopf integers\n℧ mho\nℨ Zfr zeetrf\n℩ iiota\nℬ Bernoullis Bscr bernou\nℭ Cayleys Cfr\nℯ escr\nℰ Escr expectation\nℱ Fouriertrf Fscr\n' +
  'ℳ Mellintrf Mscr phmmat\nℴ order orderof oscr\nℵ alefsym aleph\nℶ beth\nℷ gimel\nℸ daleth\nⅅ CapitalDifferentialD DD\nⅆ DifferentialD dd\n' +
  'ⅇ ExponentialE ee exponentiale\nⅈ ImaginaryI ii\n⅓ frac13\n⅔ frac23\n⅕ frac15\n⅖ frac25\n⅗ frac35\n⅘ frac45\n⅙ frac16\n⅚ frac56\n⅛ frac18\n⅜ frac38\n' +
  '⅝ frac58\n⅞ frac78\n← LeftArrow ShortLeftArrow larr leftarrow slarr\n↑ ShortUpArrow UpArrow uarr uparrow\n' +
  '→ RightArrow ShortRightArrow rarr rightarrow srarr\n↓ DownArrow ShortDownArrow darr downarrow\n↔ LeftRightArrow harr leftrightarrow\n' +
  '↕ UpDownArrow updownarrow varr\n↖ UpperLeftArrow nwarr nwarrow\n↗ UpperRightArrow nearr nearrow\n↘ LowerRightArrow searr searrow\n' +
  '↙ LowerLeftArrow swarr swarrow\n↚ nlarr nleftarrow\n↛ nrarr nrightarrow\n↝ rarrw rightsquigarrow\n↝\u{338} nrarrw\n↞ Larr twoheadleftarrow\n↟ Uarr\n' +
  '↠ Rarr twoheadrightarrow\n↡ Darr\n↢ larrtl leftarrowtail\n↣ rarrtl rightarrowtail\n↤ LeftTeeArrow mapstoleft\n↥ UpTeeArrow mapstoup\n' +
  '↦ RightTeeArrow map mapsto\n↧ DownTeeArrow mapstodown\n↩ hookleftarrow larrhk\n↪ hookrightarrow rarrhk\n↫ larrlp looparrowleft\n' +
  '↬ looparrowright rarrlp\n↭ harrw leftrightsquigarrow\n↮ nharr nleftrightarrow\n↰ Lsh lsh\n↱ Rsh rsh\n↲ ldsh\n↳ rdsh\n↵ crarr\n↶ cularr curvearrowleft\n' +
  '↷ curarr curvearrowright\n↺ circlearrowleft olarr\n↻ circlearrowright orarr\n↼ LeftVector leftharpoonup lharu\n↽ DownLeftVector leftharpoondown lhard\n' +
  '↾ RightUpVector uharr upharpoonright\n↿ LeftUpVector uharl upharpoonleft\n⇀ RightVector rharu rightharpoonup\n⇁ DownRightVector rhard rightharpoondown\n' +
  '⇂ RightDownVector dharr downharpoonright\n⇃ LeftDownVector dharl downharpoonleft\n⇄ RightArrowLeftArrow rightleftarrows rlarr\n' +
  '⇅ UpArrowDownArrow udarr\n⇆ LeftArrowRightArrow leftrightarrows lrarr\n⇇ leftleftarrows llarr\n⇈ upuparrows uuarr\n⇉ rightrightarrows rrarr\n' +
  '⇊ ddarr downdownarrows\n⇋ ReverseEquilibrium leftrightharpoons lrhar\n⇌ Equilibrium rightleftharpoons rlhar\n⇍ nLeftarrow nlArr\n' +
  '⇎ nLeftrightarrow nhArr\n⇏ nRightarrow nrArr\n⇐ DoubleLeftArrow Leftarrow lArr\n⇑ DoubleUpArrow Uparrow uArr\n' +
  '⇒ DoubleRightArrow Implies Rightarrow rArr\n⇓ DoubleDownArrow Downarrow dArr\n⇔ DoubleLeftRightArrow Leftrightarrow hArr iff\n' +
  '⇕ DoubleUpDownArrow Updownarrow vArr\n⇖ nwArr\n⇗ neArr\n⇘ seArr\n⇙ swArr\n⇚ Lleftarrow lAarr\n⇛ Rrightarrow rAarr\n⇝ zigrarr\n⇤ LeftArrowBar larrb\n' +
  '⇥ RightArrowBar rarrb\n⇵ DownArrowUpArrow duarr\n⇽ loarr\n⇾ roarr\n⇿ hoarr\n∀ ForAll forall\n∁ comp complement\n∂ PartialD part\n∂\u{338} npart\n' +
  '∃ Exists exist\n∄ NotExists nexist nexists\n∅ empty emptyset emptyv varnothing\n∇ Del nabla\n∈ Element in isin isinv\n∉ NotElement notin notinva\n' +
  '∋ ReverseElement SuchThat ni niv\n∌ NotReverseElement notni notniva\n∏ Product prod\n∐ Coproduct coprod\n∑ Sum sum\n− minus\n∓ MinusPlus mnplus mp\n' +
  '∔ dotplus plusdo\n∖ Backslash setminus setmn smallsetminus ssetmn\n∗ lowast\n∘ SmallCircle compfn\n√ Sqrt radic\n' +
  '∝ Proportional prop propto varpropto vprop\n∞ infin\n∟ angrt\n∠ ang angle\n∠⃒ nang\n∡ angmsd measuredangle\n∢ angsph\n∣ VerticalBar mid shortmid smid\n' +
  '∤ NotVerticalBar nmid nshortmid nsmid\n∥ DoubleVerticalBar par parallel shortparallel spar\n∦ NotDoubleVerticalBar npar nparallel nshortparallel nspar\n' +
  '∧ and wedge\n∨ or vee\n∩ cap\n∩︀ caps\n∪ cup\n∪︀ cups\n∫ Integral int\n∬ Int\n∭ iiint tint\n∮ ContourIntegral conint oint\n' +
  '∯ Conint DoubleContourIntegral\n∰ Cconint\n∱ cwint\n∲ ClockwiseContourIntegral cwconint\n∳ CounterClockwiseContourIntegral awconint\n' +
  '∴ Therefore there4 therefore\n∵ Because becaus because\n∶ ratio\n∷ Colon Proportion\n∸ dotminus minusd\n∺ mDDot\n∻ homtht\n∼ Tilde sim thicksim thksim\n' +
  '∼⃒ nvsim\n∽ backsim bsim\n∽\u{331} race\n∾ ac mstpos\n∾\u{333} acE\n∿ acd\n≀ VerticalTilde wr wreath\n≁ NotTilde nsim\n≂ EqualTilde eqsim esim\n' +
  '≂\u{338} NotEqualTilde nesim\n≃ TildeEqual sime simeq\n≄ NotTildeEqual nsime nsimeq\n≅ TildeFullEqual cong\n≆ simne\n≇ NotTildeFullEqual ncong\n' +
  '≈ TildeTilde ap approx asymp thickapprox thkap\n≉ NotTildeTilde nap napprox\n≊ ape approxeq\n≋ apid\n≋\u{338} napid\n≌ backcong bcong\n' +
  '≍ CupCap asympeq\n≍⃒ nvap\n≎ Bumpeq HumpDownHump bump\n≎\u{338} NotHumpDownHump nbump\n≏ HumpEqual bumpe bumpeq\n≏\u{338} NotHumpEqual nbumpe\n' +
  '≐ DotEqual doteq esdot\n≐\u{338} nedot\n≑ doteqdot eDot\n≒ efDot fallingdotseq\n≓ erDot risingdotseq\n≔ Assign colone coloneq\n≕ ecolon eqcolon\n' +
  '≖ ecir eqcirc\n≗ circeq cire\n≙ wedgeq\n≚ veeeq\n≜ triangleq trie\n≟ equest questeq\n≠ NotEqual ne\n≡ Congruent equiv\n≡⃥ bnequiv\n' +
  '≢ NotCongruent nequiv\n≤ le leq\n≤⃒ nvle\n≥ GreaterEqual ge geq\n≥⃒ nvge\n≦ LessFullEqual lE leqq\n≦\u{338} nlE nleqq\n≧ GreaterFullEqual gE geqq\n' +
  '≧\u{338} NotGreaterFullEqual ngE ngeqq\n≨ lnE lneqq\n≨︀ lvertneqq lvnE\n≩ gnE gneqq\n≩︀ gvertneqq gvnE\n≪ Lt NestedLessLess ll\n' +
  '≪\u{338} NotLessLess nLtv\n≪⃒ nLt\n≫ Gt NestedGreaterGreater gg\n≫\u{338} NotGreaterGreater nGtv\n≫⃒ nGt\n≬ between twixt\n≭ NotCupCap\n' +
  '≮ NotLess nless nlt\n≯ NotGreater ngt ngtr\n≰ NotLessEqual nle nleq\n≱ NotGreaterEqual nge ngeq\n≲ LessTilde lesssim lsim\n≳ GreaterTilde gsim gtrsim\n' +
  '≴ NotLessTilde nlsim\n≵ NotGreaterTilde ngsim\n≶ LessGreater lessgtr lg\n≷ GreaterLess gl gtrless\n≸ NotLessGreater ntlg\n≹ NotGreaterLess ntgl\n' +
  '≺ Precedes pr prec\n≻ Succeeds sc succ\n≼ PrecedesSlantEqual prcue preccurlyeq\n≽ SucceedsSlantEqual sccue succcurlyeq\n≾ PrecedesTilde precsim prsim\n' +
  '≿ SucceedsTilde scsim succsim\n≿\u{338} NotSucceedsTilde\n⊀ NotPrecedes npr nprec\n⊁ NotSucceeds nsc nsucc\n⊂ sub subset\n⊂⃒ NotSubset nsubset vnsub\n' +
  '⊃ Superset sup supset\n⊃⃒ NotSuperset nsupset vnsup\n⊄ nsub\n⊅ nsup\n⊆ SubsetEqual sube subseteq\n⊇ SupersetEqual supe supseteq\n' +
  '⊈ NotSubsetEqual nsube nsubseteq\n⊉ NotSupersetEqual nsupe nsupseteq\n⊊ subne subsetneq\n⊊︀ varsubsetneq vsubne\n⊋ supne supsetneq\n' +
  '⊋︀ varsupsetneq vsupne\n⊍ cupdot\n⊎ UnionPlus uplus\n⊏ SquareSubset sqsub sqsubset\n⊏\u{338} NotSquareSubset\n⊐ SquareSuperset sqsup sqsupset\n' +
  '⊐\u{338} NotSquareSuperset\n⊑ SquareSubsetEqual sqsube sqsubseteq\n⊒ SquareSupersetEqual sqsupe sqsupseteq\n⊓ SquareIntersection sqcap\n⊓︀ sqcaps\n' +
  '⊔ SquareUnion sqcup\n⊔︀ sqcups\n⊕ CirclePlus oplus\n⊖ CircleMinus ominus\n⊗ CircleTimes otimes\n⊘ osol\n⊙ CircleDot odot\n⊚ circledcirc ocir\n' +
  '⊛ circledast oast\n⊝ circleddash odash\n⊞ boxplus plusb\n⊟ boxminus minusb\n⊠ boxtimes timesb\n⊡ dotsquare sdotb\n⊢ RightTee vdash\n⊣ LeftTee dashv\n' +
  '⊤ DownTee top\n⊥ UpTee bot bottom perp\n⊧ models\n⊨ DoubleRightTee vDash\n⊩ Vdash\n⊪ Vvdash\n⊫ VDash\n⊬ nvdash\n⊭ nvDash\n⊮ nVdash\n⊯ nVDash\n⊰ prurel\n' +
  '⊲ LeftTriangle vartriangleleft vltri\n⊳ RightTriangle vartriangleright vrtri\n⊴ LeftTriangleEqual ltrie trianglelefteq\n⊴⃒ nvltrie\n' +
  '⊵ RightTriangleEqual rtrie trianglerighteq\n⊵⃒ nvrtrie\n⊶ origof\n⊷ imof\n⊸ multimap mumap\n⊹ hercon\n⊺ intcal intercal\n⊻ veebar\n⊽ barvee\n⊾ angrtvb\n' +
  '⊿ lrtri\n⋀ Wedge bigwedge xwedge\n⋁ Vee bigvee xvee\n⋂ Intersection bigcap xcap\n⋃ Union bigcup xcup\n⋄ Diamond diam diamond\n⋅ sdot\n⋆ Star sstarf\n' +
  '⋇ divideontimes divonx\n⋈ bowtie\n⋉ ltimes\n⋊ rtimes\n⋋ leftthreetimes lthree\n⋌ rightthreetimes rthree\n⋍ backsimeq bsime\n⋎ curlyvee cuvee\n' +
  '⋏ curlywedge cuwed\n⋐ Sub Subset\n⋑ Sup Supset\n⋒ Cap\n⋓ Cup\n⋔ fork pitchfork\n⋕ epar\n⋖ lessdot ltdot\n⋗ gtdot gtrdot\n⋘ Ll\n⋘\u{338} nLl\n⋙ Gg ggg\n' +
  '⋙\u{338} nGg\n⋚ LessEqualGreater leg lesseqgtr\n⋚︀ lesg\n⋛ GreaterEqualLess gel gtreqless\n⋛︀ gesl\n⋞ cuepr curlyeqprec\n⋟ cuesc curlyeqsucc\n' +
  '⋠ NotPrecedesSlantEqual nprcue\n⋡ NotSucceedsSlantEqual nsccue\n⋢ NotSquareSubsetEqual nsqsube\n⋣ NotSquareSupersetEqual nsqsupe\n⋦ lnsim\n⋧ gnsim\n' +
  '⋨ precnsim prnsim\n⋩ scnsim succnsim\n⋪ NotLeftTriangle nltri ntriangleleft\n⋫ NotRightTriangle nrtri ntriangleright\n' +
  '⋬ NotLeftTriangleEqual nltrie ntrianglelefteq\n⋭ NotRightTriangleEqual nrtrie ntrianglerighteq\n⋮ vellip\n⋯ ctdot\n⋰ utdot\n⋱ dtdot\n⋲ disin\n⋳ isinsv\n' +
  '⋴ isins\n⋵ isindot\n⋵\u{338} notindot\n⋶ notinvc\n⋷ notinvb\n⋹ isinE\n⋹\u{338} notinE\n⋺ nisd\n⋻ xnis\n⋼ nis\n⋽ notnivc\n⋾ notnivb\n⌅ barwed barwedge\n' +
  '⌆ Barwed doublebarwedge\n⌈ LeftCeiling lceil\n⌉ RightCeiling rceil\n⌊ LeftFloor lfloor\n⌋ RightFloor rfloor\n⌌ drcrop\n⌍ dlcrop\n⌎ urcrop\n⌏ ulcrop\n' +
  '⌐ bnot\n⌒ profline\n⌓ profsurf\n⌕ telrec\n⌖ target\n⌜ ulcorn ulcorner\n⌝ urcorn urcorner\n⌞ dlcorn llcorner\n⌟ drcorn lrcorner\n⌢ frown sfrown\n' +
  '⌣ smile ssmile\n⌭ cylcty\n⌮ profalar\n⌶ topbot\n⌽ ovbar\n⌿ solbar\n⍼ angzarr\n⎰ lmoust lmoustache\n⎱ rmoust rmoustache\n⎴ OverBracket tbrk\n' +
  '⎵ UnderBracket bbrk\n⎶ bbrktbrk\n⏜ OverParenthesis\n⏝ UnderParenthesis\n⏞ OverBrace\n⏟ UnderBrace\n⏢ trpezium\n⏧ elinters\n␣ blank\nⓈ circledS oS\n' +
  '─ HorizontalLine boxh\n│ boxv\n┌ boxdr\n┐ boxdl\n└ boxur\n┘ boxul\n├ boxvr\n┤ boxvl\n┬ boxhd\n┴ boxhu\n┼ boxvh\n═ boxH\n║ boxV\n╒ boxdR\n╓ boxDr\n' +
  '╔ boxDR\n╕ boxdL\n╖ boxDl\n╗ boxDL\n╘ boxuR\n╙ boxUr\n╚ boxUR\n╛ boxuL\n╜ boxUl\n╝ boxUL\n╞ boxvR\n╟ boxVr\n╠ boxVR\n╡ boxvL\n╢ boxVl\n╣ boxVL\n' +
  '╤ boxHd\n╥ boxhD\n╦ boxHD\n╧ boxHu\n╨ boxhU\n╩ boxHU\n╪ boxvH\n╫ boxVh\n╬ boxVH\n▀ uhblk\n▄ lhblk\n█ block\n░ blk14\n▒ blk12\n▓ blk34\n' +
  '□ Square squ square\n▪ FilledVerySmallSquare blacksquare squarf squf\n▫ EmptyVerySmallSquare\n▭ rect\n▮ marker\n▱ fltns\n△ bigtriangleup xutri\n' +
  '▴ blacktriangle utrif\n▵ triangle utri\n▸ blacktriangleright rtrif\n▹ rtri triangleright\n▽ bigtriangledown xdtri\n▾ blacktriangledown dtrif\n' +
  '▿ dtri triangledown\n◂ blacktriangleleft ltrif\n◃ ltri triangleleft\n◊ loz lozenge\n○ cir\n◬ tridot\n◯ bigcirc xcirc\n◸ ultri\n◹ urtri\n◺ lltri\n' +
  '◻ EmptySmallSquare\n◼ FilledSmallSquare\n★ bigstar starf\n☆ star\n☎ phone\n♀ female\n♂ male\n♠ spades spadesuit\n♣ clubs clubsuit\n♥ hearts heartsuit\n' +
  '♦ diamondsuit diams\n♪ sung\n♭ flat\n♮ natur natural\n♯ sharp\n✓ check checkmark\n✗ cross\n✠ malt maltese\n✶ sext\n❘ VerticalSeparator\n❲ lbbrk\n' +
  '❳ rbbrk\n⟈ bsolhsub\n⟉ suphsol\n⟦ LeftDoubleBracket lobrk\n⟧ RightDoubleBracket robrk\n⟨ LeftAngleBracket lang langle\n⟩ RightAngleBracket rang rangle\n' +
  '⟪ Lang\n⟫ Rang\n⟬ loang\n⟭ roang\n⟵ LongLeftArrow longleftarrow xlarr\n⟶ LongRightArrow longrightarrow xrarr\n' +
  '⟷ LongLeftRightArrow longleftrightarrow xharr\n⟸ DoubleLongLeftArrow Longleftarrow xlArr\n⟹ DoubleLongRightArrow Longrightarrow xrArr\n' +
  '⟺ DoubleLongLeftRightArrow Longleftrightarrow xhArr\n⟼ longmapsto xmap\n⟿ dzigrarr\n⤂ nvlArr\n⤃ nvrArr\n⤄ nvHarr\n⤅ Map\n⤌ lbarr\n⤍ bkarow rbarr\n' +
  '⤎ lBarr\n⤏ dbkarow rBarr\n⤐ RBarr drbkarow\n⤑ DDotrahd\n⤒ UpArrowBar\n⤓ DownArrowBar\n⤖ Rarrtl\n⤙ latail\n⤚ ratail\n⤛ lAtail\n⤜ rAtail\n⤝ larrfs\n' +
  '⤞ rarrfs\n⤟ larrbfs\n⤠ rarrbfs\n⤣ nwarhk\n⤤ nearhk\n⤥ hksearow searhk\n⤦ hkswarow swarhk\n⤧ nwnear\n⤨ nesear toea\n⤩ seswar tosa\n⤪ swnwar\n⤳ rarrc\n' +
  '⤳\u{338} nrarrc\n⤵ cudarrr\n⤶ ldca\n⤷ rdca\n⤸ cudarrl\n⤹ larrpl\n⤼ curarrm\n⤽ cularrp\n⥅ rarrpl\n⥈ harrcir\n⥉ Uarrocir\n⥊ lurdshar\n⥋ ldrushar\n' +
  '⥎ LeftRightVector\n⥏ RightUpDownVector\n⥐ DownLeftRightVector\n⥑ LeftUpDownVector\n⥒ LeftVectorBar\n⥓ RightVectorBar\n⥔ RightUpVectorBar\n' +
  '⥕ RightDownVectorBar\n⥖ DownLeftVectorBar\n⥗ DownRightVectorBar\n⥘ LeftUpVectorBar\n⥙ LeftDownVectorBar\n⥚ LeftTeeVector\n⥛ RightTeeVector\n' +
  '⥜ RightUpTeeVector\n⥝ RightDownTeeVector\n⥞ DownLeftTeeVector\n⥟ DownRightTeeVector\n⥠ LeftUpTeeVector\n⥡ LeftDownTeeVector\n⥢ lHar\n⥣ uHar\n⥤ rHar\n' +
  '⥥ dHar\n⥦ luruhar\n⥧ ldrdhar\n⥨ ruluhar\n⥩ rdldhar\n⥪ lharul\n⥫ llhard\n⥬ rharul\n⥭ lrhard\n⥮ UpEquilibrium udhar\n⥯ ReverseUpEquilibrium duhar\n' +
  '⥰ RoundImplies\n⥱ erarr\n⥲ simrarr\n⥳ larrsim\n⥴ rarrsim\n⥵ rarrap\n⥶ ltlarr\n⥸ gtrarr\n⥹ subrarr\n⥻ suplarr\n⥼ lfisht\n⥽ rfisht\n⥾ ufisht\n⥿ dfisht\n' +
  '⦅ lopar\n⦆ ropar\n⦋ lbrke\n⦌ rbrke\n⦍ lbrkslu\n⦎ rbrksld\n⦏ lbrksld\n⦐ rbrkslu\n⦑ langd\n⦒ rangd\n⦓ lparlt\n⦔ rpargt\n⦕ gtlPar\n⦖ ltrPar\n⦚ vzigzag\n' +
  '⦜ vangrt\n⦝ angrtvbd\n⦤ ange\n⦥ range\n⦦ dwangle\n⦧ uwangle\n⦨ angmsdaa\n⦩ angmsdab\n⦪ angmsdac\n⦫ angmsdad\n⦬ angmsdae\n⦭ angmsdaf\n⦮ angmsdag\n' +
  '⦯ angmsdah\n⦰ bemptyv\n⦱ demptyv\n⦲ cemptyv\n⦳ raemptyv\n⦴ laemptyv\n⦵ ohbar\n⦶ omid\n⦷ opar\n⦹ operp\n⦻ olcross\n⦼ odsold\n⦾ olcir\n⦿ ofcir\n⧀ olt\n' +
  '⧁ ogt\n⧂ cirscir\n⧃ cirE\n⧄ solb\n⧅ bsolb\n⧉ boxbox\n⧍ trisb\n⧎ rtriltri\n⧏ LeftTriangleBar\n⧏\u{338} NotLeftTriangleBar\n⧐ RightTriangleBar\n' +
  '⧐\u{338} NotRightTriangleBar\n⧜ iinfin\n⧝ infintie\n⧞ nvinfin\n⧣ eparsl\n⧤ smeparsl\n⧥ eqvparsl\n⧫ blacklozenge lozf\n⧴ RuleDelayed\n⧶ dsol\n' +
  '⨀ bigodot xodot\n⨁ bigoplus xoplus\n⨂ bigotimes xotime\n⨄ biguplus xuplus\n⨆ bigsqcup xsqcup\n⨌ iiiint qint\n⨍ fpartint\n⨐ cirfnint\n⨑ awint\n' +
  '⨒ rppolint\n⨓ scpolint\n⨔ npolint\n⨕ pointint\n⨖ quatint\n⨗ intlarhk\n⨢ pluscir\n⨣ plusacir\n⨤ simplus\n⨥ plusdu\n⨦ plussim\n⨧ plustwo\n⨩ mcomma\n' +
  '⨪ minusdu\n⨭ loplus\n⨮ roplus\n⨯ Cross\n⨰ timesd\n⨱ timesbar\n⨳ smashp\n⨴ lotimes\n⨵ rotimes\n⨶ otimesas\n⨷ Otimes\n⨸ odiv\n⨹ triplus\n⨺ triminus\n' +
  '⨻ tritime\n⨼ intprod iprod\n⨿ amalg\n⩀ capdot\n⩂ ncup\n⩃ ncap\n⩄ capand\n⩅ cupor\n⩆ cupcap\n⩇ capcup\n⩈ cupbrcap\n⩉ capbrcup\n⩊ cupcup\n⩋ capcap\n' +
  '⩌ ccups\n⩍ ccaps\n⩐ ccupssm\n⩓ And\n⩔ Or\n⩕ andand\n⩖ oror\n⩗ orslope\n⩘ andslope\n⩚ andv\n⩛ orv\n⩜ andd\n⩝ ord\n⩟ wedbar\n⩦ sdote\n⩪ simdot\n' +
  '⩭ congdot\n⩭\u{338} ncongdot\n⩮ easter\n⩯ apacir\n⩰ apE\n⩰\u{338} napE\n⩱ eplus\n⩲ pluse\n⩳ Esim\n⩴ Colone\n⩵ Equal\n⩷ ddotseq eDDot\n⩸ equivDD\n' +
  '⩹ ltcir\n⩺ gtcir\n⩻ ltquest\n⩼ gtquest\n⩽ LessSlantEqual leqslant les\n⩽\u{338} NotLessSlantEqual nleqslant nles\n⩾ GreaterSlantEqual geqslant ges\n' +
  '⩾\u{338} NotGreaterSlantEqual ngeqslant nges\n⩿ lesdot\n⪀ gesdot\n⪁ lesdoto\n⪂ gesdoto\n⪃ lesdotor\n⪄ gesdotol\n⪅ lap lessapprox\n⪆ gap gtrapprox\n' +
  '⪇ lne lneq\n⪈ gne gneq\n⪉ lnap lnapprox\n⪊ gnap gnapprox\n⪋ lEg lesseqqgtr\n⪌ gEl gtreqqless\n⪍ lsime\n⪎ gsime\n⪏ lsimg\n⪐ gsiml\n⪑ lgE\n⪒ glE\n' +
  '⪓ lesges\n⪔ gesles\n⪕ els eqslantless\n⪖ egs eqslantgtr\n⪗ elsdot\n⪘ egsdot\n⪙ el\n⪚ eg\n⪝ siml\n⪞ simg\n⪟ simlE\n⪠ simgE\n⪡ LessLess\n' +
  '⪡\u{338} NotNestedLessLess\n⪢ GreaterGreater\n⪢\u{338} NotNestedGreaterGreater\n⪤ glj\n⪥ gla\n⪦ ltcc\n⪧ gtcc\n⪨ lescc\n⪩ gescc\n⪪ smt\n⪫ lat\n⪬ smte\n' +
  '⪬︀ smtes\n⪭ late\n⪭︀ lates\n⪮ bumpE\n⪯ PrecedesEqual pre preceq\n⪯\u{338} NotPrecedesEqual npre npreceq\n⪰ SucceedsEqual sce succeq\n' +
  '⪰\u{338} NotSucceedsEqual nsce nsucceq\n⪳ prE\n⪴ scE\n⪵ precneqq prnE\n⪶ scnE succneqq\n⪷ prap precapprox\n⪸ scap succapprox\n⪹ precnapprox prnap\n' +
  '⪺ scnap succnapprox\n⪻ Pr\n⪼ Sc\n⪽ subdot\n⪾ supdot\n⪿ subplus\n⫀ supplus\n⫁ submult\n⫂ supmult\n⫃ subedot\n⫄ supedot\n⫅ subE subseteqq\n' +
  '⫅\u{338} nsubE nsubseteqq\n⫆ supE supseteqq\n⫆\u{338} nsupE nsupseteqq\n⫇ subsim\n⫈ supsim\n⫋ subnE subsetneqq\n⫋︀ varsubsetneqq vsubnE\n' +
  '⫌ supnE supsetneqq\n⫌︀ varsupsetneqq vsupnE\n⫏ csub\n⫐ csup\n⫑ csube\n⫒ csupe\n⫓ subsup\n⫔ supsub\n⫕ subsub\n⫖ supsup\n⫗ suphsub\n⫘ supdsub\n⫙ forkv\n' +
  '⫚ topfork\n⫛ mlcp\n⫤ Dashv DoubleLeftTee\n⫦ Vdashl\n⫧ Barv\n⫨ vBar\n⫩ vBarv\n⫫ Vbar\n⫬ Not\n⫭ bNot\n⫮ rnmid\n⫯ cirmid\n⫰ midcir\n⫱ topcir\n⫲ nhpar\n' +
  '⫳ parsim\n⫽ parsl\n⫽⃥ nparsl\nﬀ fflig\nﬁ filig\nﬂ fllig\nﬃ ffilig\nﬄ ffllig\n𝒜 Ascr\n𝒞 Cscr\n𝒟 Dscr\n𝒢 Gscr\n𝒥 Jscr\n𝒦 Kscr\n𝒩 Nscr\n𝒪 Oscr\n𝒫 Pscr\n' +
  '𝒬 Qscr\n𝒮 Sscr\n𝒯 Tscr\n𝒰 Uscr\n𝒱 Vscr\n𝒲 Wscr\n𝒳 Xscr\n𝒴 Yscr\n𝒵 Zscr\n𝒶 ascr\n𝒷 bscr\n𝒸 cscr\n𝒹 dscr\n𝒻 fscr\n𝒽 hscr\n𝒾 iscr\n𝒿 jscr\n𝓀 kscr\n𝓁 lscr\n' +
  '𝓂 mscr\n𝓃 nscr\n𝓅 pscr\n𝓆 qscr\n𝓇 rscr\n𝓈 sscr\n𝓉 tscr\n𝓊 uscr\n𝓋 vscr\n𝓌 wscr\n𝓍 xscr\n𝓎 yscr\n𝓏 zscr\n𝔄 Afr\n𝔅 Bfr\n𝔇 Dfr\n𝔈 Efr\n𝔉 Ffr\n𝔊 Gfr\n' +
  '𝔍 Jfr\n𝔎 Kfr\n𝔏 Lfr\n𝔐 Mfr\n𝔑 Nfr\n𝔒 Ofr\n𝔓 Pfr\n𝔔 Qfr\n𝔖 Sfr\n𝔗 Tfr\n𝔘 Ufr\n𝔙 Vfr\n𝔚 Wfr\n𝔛 Xfr\n𝔜 Yfr\n𝔞 afr\n𝔟 bfr\n𝔠 cfr\n𝔡 dfr\n𝔢 efr\n𝔣 ffr\n' +
  '𝔤 gfr\n𝔥 hfr\n𝔦 ifr\n𝔧 jfr\n𝔨 kfr\n𝔩 lfr\n𝔪 mfr\n𝔫 nfr\n𝔬 ofr\n𝔭 pfr\n𝔮 qfr\n𝔯 rfr\n𝔰 sfr\n𝔱 tfr\n𝔲 ufr\n𝔳 vfr\n𝔴 wfr\n𝔵 xfr\n𝔶 yfr\n𝔷 zfr\n𝔸 Aopf\n' +
  '𝔹 Bopf\n𝔻 Dopf\n𝔼 Eopf\n𝔽 Fopf\n𝔾 Gopf\n𝕀 Iopf\n𝕁 Jopf\n𝕂 Kopf\n𝕃 Lopf\n𝕄 Mopf\n𝕆 Oopf\n𝕊 Sopf\n𝕋 Topf\n𝕌 Uopf\n𝕍 Vopf\n𝕎 Wopf\n𝕏 Xopf\n𝕐 Yopf\n𝕒 aopf\n' +
  '𝕓 bopf\n𝕔 copf\n𝕕 dopf\n𝕖 eopf\n𝕗 fopf\n𝕘 gopf\n𝕙 hopf\n𝕚 iopf\n𝕛 jopf\n𝕜 kopf\n𝕝 lopf\n𝕞 mopf\n𝕟 nopf\n𝕠 oopf\n𝕡 popf\n𝕢 qopf\n𝕣 ropf\n𝕤 sopf\n𝕥 topf\n' +
  '𝕦 uopf\n𝕧 vopf\n𝕨 wopf\n𝕩 xopf\n𝕪 yopf\n𝕫 zopf\n';

export const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  // The one character the table cannot hold, being its separator.
  ['NewLine', '\n'],
  ...TABLE.trimEnd()
    .split('\n')
    .flatMap((line) => {
      const [char, ...names] = line.split(' ');
      return names.map((name): [string, string] => [name, char!]);
    }),
]);

/** What browsers read the numbers 128 to 159 as (Windows-1252): `&#151;` is an em dash. */
const WINDOWS_1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

/** One entity, whole. */
export const ENTITY_SOURCE = '&(?:#\\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});';
const WHOLE = new RegExp(`^${ENTITY_SOURCE}$`);
const ALL = new RegExp(ENTITY_SOURCE, 'g');

/** The character an entity stands for, or null for text that is no known entity. */
export function entityChar(entity: string): string | null {
  if (!WHOLE.test(entity)) return null;
  const body = entity.slice(1, -1);
  if (body[0] !== '#') return NAMED_ENTITIES.get(body) ?? null;
  const code = /^#x/i.test(body) ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
  if (code >= 0x80 && code <= 0x9f) return WINDOWS_1252[code - 0x80]!;
  return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : null;
}

/** A text with its entities read as characters. Once only: `&amp;lt;` is `&lt;`. */
export const decodeEntities = (text: string): string =>
  text.includes('&') ? text.replace(ALL, (entity) => entityChar(entity) ?? entity) : text;
