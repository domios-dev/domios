/* Fragment shaders for the presence materials. Each reads the shared uniforms from kit.ts (GLSL_COMMON). */

/** Atmosphere: domain-warped smoke in the theme's hues. It condenses where its attention is and exhales on done. */
export const ATMOSPHERE = `
void main(){
  float aspect = uRes.x / uRes.y;
  vec2 uv = vUv;
  vec2 p = vec2(uv.x * aspect, uv.y) * 2.2;
  vec2 f = vec2(uFocus.x * aspect, uFocus.y) * 2.2;
  float t = uPhase;
  vec2 toF = f - p;
  p += toF * uGather * 0.35 * smoothstep(2.5, 0.0, length(toF));
  vec2 q = vec2(fbm(p + vec2(0.0, t * 0.35)), fbm(p + vec2(5.2, 1.3) - t * 0.28));
  vec2 r = vec2(fbm(p + 3.0 * q + vec2(1.7, 9.2) + t * 0.42), fbm(p + 3.0 * q + vec2(8.3, 2.8) - t * 0.3));
  float smoke = fbm(p + 3.0 * r);
  float density = smoothstep(0.28, 1.0, smoke);
  float fd = length((uv - uFocus) * vec2(aspect, 1.0));
  float mask = mix(1.0, exp(-fd * fd * 5.0), uGather);
  float edge = smoothstep(0.0, 0.14, uv.y) * smoothstep(1.0, 0.82, uv.y) * smoothstep(0.0, 0.06, uv.x) * smoothstep(1.0, 0.94, uv.x);
  vec3 hue = themeHue(q.x * 0.8 + r.y * 0.5 + t * 0.03);
  // The smoke condenses into the state's sign, keeping its own texture, like skywriting.
  float sd = signDist(uv);
  float written = smoothstep(0.3, -0.05, sd) * (0.6 + 0.4 * smoke);
  float a = mix(density * mask, max(density * mask * 0.3, written), uSignMix) * edge * uBright;
  float ring = exp(-pow((fd - (1.0 - uPulse) * 1.3) * 8.0, 2.0)) * uPulse * edge;
  vec3 col = mix(uBg, hue, clamp(a * 1.3, 0.0, 1.0));
  col += mix(uFg, hue, 0.5) * pow(density, 3.0) * mask * edge * 0.3 * uBright * (1.0 - 0.6 * uSignMix);
  col += mix(uFg, hue, 0.35) * exp(-max(sd, 0.0) * 9.0) * uSignMix * 0.25 * edge;
  col += mix(uGoodC, uFg, 0.3) * ring * 0.55;
  gl_FragColor = vec4(col, 1.0);
}`;

/** Aurora: luminous ribbons with ray streaks. They braid while working, converge to think, and lean towards what needs you. */
export const AURORA = `
void main(){
  float aspect = uRes.x / uRes.y;
  vec2 uv = vUv;
  float t = uPhase;
  vec3 col = uBg;
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float amp = mix(0.2, 0.035, uGather) * (0.6 + 0.4 * sin(fi * 1.7));
    float centerY = mix(0.5 + (fi - 2.0) * 0.085, uFocus.y, uGather * 0.8);
    float wave = sin(uv.x * aspect * (1.4 + fi * 0.45) + t * (0.6 + fi * 0.17) + fi * 1.3) * amp
      + (fbm(vec2(uv.x * aspect * 1.2 + fi * 3.1, t * 0.25 + fi)) - 0.5) * 0.25 * (1.0 - uGather * 0.6);
    float lean = exp(-pow((uv.x - uFocus.x) * 3.2, 2.0)) * uGather * 0.14 * sin(t * 2.6 + fi);
    float y = centerY + wave + lean;
    float width = mix(0.034, 0.013, uGather) + 0.025 * uPulse;
    float band = exp(-pow((uv.y - y) / width, 2.0));
    float rays = 0.6 + 0.4 * noise(vec2(uv.x * aspect * 26.0 + fi * 7.0, t * 0.7));
    float glow = exp(-abs(uv.y - y) / (width * 5.0)) * 0.32;
    vec3 hue = themeHue(fi * 0.19 + uv.x * 0.22 + t * 0.02);
    col += hue * (band * rays + glow) * uBright * 0.55 * (1.0 - 0.55 * uSignMix);
  }
  // The ribbons' light gathers into the state's sign.
  float sd = signDist(uv);
  vec3 signHue = themeHue(uv.x * 0.3 + t * 0.03);
  col += signHue * (smoothstep(0.08, -0.04, sd) * 0.9 + exp(-max(sd, 0.0) * 6.0) * 0.45) * uSignMix * uBright;
  float sweep = exp(-pow((uv.x - (1.15 - uPulse * 1.3)) * 7.0, 2.0)) * uPulse;
  col += mix(uGoodC, uFg, 0.35) * sweep * exp(-pow((uv.y - 0.5) * 4.0, 2.0)) * 0.8;
  float edge = smoothstep(0.0, 0.07, uv.x) * smoothstep(1.0, 0.93, uv.x) * smoothstep(0.0, 0.1, uv.y) * smoothstep(1.0, 0.9, uv.y);
  gl_FragColor = vec4(mix(uBg, col, edge), 1.0);
}`;

/** Liquid light: drops of iridescent liquid that merge when it gathers, spread when it works, and ripple on done. */
export const LIQUID = `
void main(){
  float aspect = uRes.x / uRes.y;
  vec2 uv = vUv;
  vec2 p = vec2(uv.x * aspect, uv.y);
  float t = uPhase;
  vec2 f = vec2(uFocus.x * aspect, uFocus.y);
  float field = 0.0;
  for (int i = 0; i < 7; i++) {
    float fi = float(i);
    float spread = mix(aspect * 0.3, 0.04, uGather);
    vec2 c = f + vec2(cos(t * 0.7 + fi * 2.4) * spread * (0.4 + 0.6 * fract(fi * 0.37)), sin(t * 0.9 + fi * 1.7) * mix(0.24, 0.04, uGather));
    float r = mix(0.12, 0.085, uGather) * (0.8 + 0.4 * fract(fi * 0.61)) * (1.0 + 0.25 * uPulse);
    vec2 dv = p - c;
    float d2 = dot(dv, dv) + 1e-3;
    field += r * r / d2;
  }
  // The liquid flows into the state's sign; the free drops shrink while it holds the shape.
  float sd = signDist(uv);
  field = mix(field, field * 0.06 + 1.5 * smoothstep(0.22, -0.08, sd), uSignMix);
  float surface = smoothstep(0.92, 1.06, field);
  // Thin film: hue follows thickness (log of the field) and a slow drift across the space.
  float thickness = log(max(field, 1e-3));
  // Thickness saturates inside a drop, so its body is one even colour and the film plays only near the surface.
  float film = clamp(thickness, 0.0, 1.4) * 0.16 + uv.x * 0.3 + uv.y * 0.12 + t * 0.04;
  vec3 hue = themeHue(film);
  // A soft top light across the whole drop gives it volume without spots at the centres.
  hue *= 0.82 + 0.3 * smoothstep(0.0, 1.0, uv.y);
  float rim = smoothstep(0.92, 1.0, field) - smoothstep(1.0, 1.3, field);
  vec3 col = mix(uBg, hue * 0.85, surface * uBright);
  col += mix(uFg, hue, 0.4) * rim * 0.55 * uBright;
  col += hue * smoothstep(0.35, 0.92, field) * (1.0 - surface) * 0.16 * uBright;
  float fd = length(p - f);
  col += mix(uGoodC, uFg, 0.4) * exp(-pow((fd - (1.0 - uPulse) * aspect * 0.6) * 14.0, 2.0)) * uPulse * 0.6;
  gl_FragColor = vec4(col, 1.0);
}`;
