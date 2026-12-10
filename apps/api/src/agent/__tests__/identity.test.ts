import { describe, it, expect } from 'vitest'
import { isAnotherName, sameNameAsWritten } from '../identity'

describe('the same name, as written', () => {
  it('holds for a shorter and a longer form of one name', () => {
    expect(sameNameAsWritten('Jane Doe', 'jane doe')).toBe(true)
    expect(sameNameAsWritten('Jane', 'Jane Doe')).toBe(true)
    expect(sameNameAsWritten('Jane A. Doe', 'Jane Doe')).toBe(true)
    expect(sameNameAsWritten('Dr. José Pérez', 'Jose Perez')).toBe(true)
    expect(sameNameAsWritten('Jane Marie Doe', 'Jane Doe')).toBe(true)
  })
  it('does not hold for another first name or another last name', () => {
    expect(sameNameAsWritten('Michael Smith', 'Daniel Weber')).toBe(false)
    expect(sameNameAsWritten('Jane Doe', 'Jane Miller')).toBe(false)
    expect(sameNameAsWritten('Tom Doe', 'Jane Doe')).toBe(false)
  })
  it('decides nothing when one side has no name', () => {
    expect(sameNameAsWritten(null, 'Jane Doe')).toBe(true)
    expect(sameNameAsWritten('', 'Jane Doe')).toBe(true)
  })
})

describe('a phone number on file under another name', () => {
  const onFile = { contactId: 'c1', name: 'Michael Smith', email: 'm.smith@example.com' }
  it('is another name when the names differ', () => {
    expect(isAnotherName(onFile, 'Daniel Weber', null)).toBe(true)
  })
  it('is not when the names agree, when the email given is the one on file, or when nobody is on file', () => {
    expect(isAnotherName(onFile, 'Mike Smith', null)).toBe(true) // a nickname is asked about
    expect(isAnotherName(onFile, 'Michael Smith', null)).toBe(false)
    expect(isAnotherName(onFile, 'Daniel Weber', 'M.Smith@example.com')).toBe(false)
    expect(isAnotherName(null, 'Daniel Weber', null)).toBe(false)
    expect(isAnotherName({ contactId: 'c1', name: null, email: null }, 'Daniel Weber', null)).toBe(false)
  })
})
