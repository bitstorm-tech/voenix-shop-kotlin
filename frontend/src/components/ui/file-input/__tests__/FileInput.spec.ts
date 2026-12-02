import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import FileInput from '../FileInput.vue'

describe('FileInput', () => {
  // A capture attribute makes mobile browsers skip the camera-or-gallery chooser.
  it('renders no capture attribute', () => {
    const wrapper = mount(FileInput)
    expect(wrapper.get('input[type="file"]').attributes()).not.toHaveProperty('capture')
  })
})
