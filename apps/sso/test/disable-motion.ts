// jsdom exposes CSS motion events but cannot emit them when an animation finishes.
Reflect.deleteProperty(window, "AnimationEvent");
Reflect.deleteProperty(window, "TransitionEvent");
const inlineStyle = document.createElement("div").style;
const cssProperties: object = Object.getPrototypeOf(inlineStyle);
Reflect.deleteProperty(cssProperties, "WebkitAnimation");
Reflect.deleteProperty(cssProperties, "WebkitTransition");
