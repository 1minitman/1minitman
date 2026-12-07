// Reanimated runs its animations on a native thread that does not exist under Jest. With the
// library's resolver (jest.config.js) its JavaScript stand-in runs instead, so an animation can
// be advanced with fake timers; this adds its matchers.
jest.requireActual<{ setUpTests: () => void }>('react-native-reanimated').setUpTests();
